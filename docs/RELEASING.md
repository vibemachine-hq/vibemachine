# Releasing VibeMachine

A release is a git tag `vX.Y.Z` on `main` that equals the version in `package.json`. Pushing the tag publishes the
multi-arch images to GHCR (`.github/workflows/images.yml`) and then a GitHub Release with the changelog section as
notes (`.github/workflows/release.yml`). install.sh installs the latest GitHub Release by default, and masters on
the `stable` update channel offer it in Settings > Updates (the `prerelease` channel offers it too).

Pushing a release tag is public and cannot be taken back once images and the release are out. Agents prepare a
release up to the tag and ask the owner; only the owner (or an agent with the owner's explicit approval) pushes it.

## Versions

- `X.Y.Z`: a stable release. It gets the image tags `vX.Y.Z` and `latest`, and the GitHub Release is marked latest.
- `X.Y.Z-rc.N`: a release candidate. It gets the image tag `vX.Y.Z-rc.N` (no `latest`) and a GitHub pre-release.
  install.sh and the `stable` update channel ignore it; the `prerelease` channel offers it.
- `X.Y.Z-nightly.YYYYMMDD`: the nightly of develop (task VM-1360), published by `.github/workflows/nightly.yml` at
  02:00 UTC (and by hand: Actions › Nightly › Run workflow, `force` to publish an unchanged develop) only when develop
  changed since the last nightly and CI passed on that commit; the job summary says why when nothing is published
  (`scripts/nightly.mjs`). `X.Y.Z` is the next patch of `package.json`'s version (`0.5.0` → `0.5.1-nightly.…`, newer than
  `v0.5.0`, older than `v0.5.1`), or the rc's core during an rc phase. Image tags `nightly`, the version and
  `sha-<short>`, no git release; the build stamp is `X.Y.Z-nightly.YYYYMMDD+<short sha>`. Once the images are out the
  git tag `nightly` moves to its commit and the git tag `X.Y.Z-nightly.YYYYMMDD` is added (install.sh `--version` and
  the self-update of install.sh installs read the compose files and install.sh by that name). Masters on the
  `prerelease` channel offer it.
- Pre-1.0: bump Y for a release with new features or breaking changes, and Z for fixes only. Deprecations follow
  `docs/COMPATIBILITY.md`.

## Steps

1. **Start from a green `main`.** The gate must pass on the release commit (`scripts/gate.sh`, `VIBEM_GATE_E2E=all`),
   and CI on GitHub must be green for it.
2. **Bump the version** in the root `package.json`, every `packages/*/package.json` and `VERSION` in
   `packages/shared/src/constants.ts`. They are always equal (`packages/master/src/build-info.test.ts` checks it), and
   `scripts/build-info.mjs` reads the root's.

   ```sh
   v=0.5.1
   for f in package.json packages/*/package.json; do
     sed -i "0,/\"version\": \"[^\"]*\"/s//\"version\": \"$v\"/" "$f"
   done
   sed -i "s/^export const VERSION = '[^']*';/export const VERSION = '$v';/" packages/shared/src/constants.ts
   ```

3. **Write the changelog section.** Generate it from the commits since the last tag, using the done tasks for titles
   and groups, then edit it by hand: merge related entries, drop internal ones, add upgrade notes.

   ```sh
   vibem task ls --status done --all --json > /tmp/done-tasks.json
   node scripts/release.mjs changelog --tasks /tmp/done-tasks.json --write   # section for package.json's version
   $EDITOR CHANGELOG.md
   node scripts/release.mjs notes                                           # what the release notes will say
   ```

   Without a previous tag, pass `--since <ref>`.
4. **Check the release files locally.** This fails on a tag that is not the package version or on a missing
   changelog section, exactly as the workflow does:

   ```sh
   git tag v$v                    # local only, not pushed
   node scripts/release.mjs assets --tag v$v --out /tmp/release
   TAG=v$v DRY_RUN=1 scripts/github-release.sh /tmp/release
   (cd /tmp/release/assets && sha256sum -c SHA256SUMS)
   git tag -d v$v
   ```

5. **Commit and merge** `chore(release): v$v (VM-<n>)` to `main` through the usual merge (green gate).
6. **Tag and push** (owner). Tag the merged commit on `main`. The workflows run on GitHub, so the tag must reach
   the GitHub repo. If your primary remote is your own git server and GitHub is a push mirror
   (`docs/PUBLISHING.md`), the mirror pushes only `main`, never tags. First wait until the mirror has the commit
   (approve the mirror push if `push_public` is in the gates), then push the tag to both remotes:

   ```sh
   git fetch origin && git tag -a v$v -m "VibeMachine v$v" origin/main
   git ls-remote https://github.com/vibemachine-hq/vibemachine.git refs/heads/main   # must show the tagged commit
   git push origin v$v                                                                # the primary remote
   git push https://github.com/vibemachine-hq/vibemachine.git v$v                     # starts the workflows
   ```

   If GitHub is the primary remote, `git push origin v$v` is all it takes.

7. **Watch the workflows.**
   - **Images** builds and smoke-tests both arches, then tags `vX.Y.Z` (+ `latest`) on GHCR.
   - **Release** checks the tag and the changelog, waits for that Images run (up to 120 min), then creates the GitHub
     Release with `install.sh`, `docker-compose.yml`, `docker-compose.release.yml` and `SHA256SUMS`. If the images
     fail, no release is created. Fix the problem and rerun the failed jobs. A rerun replaces the notes and assets of
     an existing release.
8. **Check the result.**
   - `curl -fsSL https://raw.githubusercontent.com/vibemachine-hq/vibemachine/v$v/install.sh | sh -s -- --version v$v`
     on a clean machine, or `scripts/install-it.sh` (it installs the GHCR images of `v<package.json version>`).
   - `docker pull ghcr.io/vibemachine-hq/vibemachine:v$v` works anonymously on amd64 and arm64.
   - A master on the previous release shows the update in Settings > Updates (Check now). Update now finishes
     healthy.

## Dry run

Actions > Release > Run workflow with an existing tag and `dry_run` on (the default) runs the checks and prints the
notes, the `gh release create` command and `SHA256SUMS`, and publishes nothing. On a fork, pushing a tag runs the
whole thing against the fork. images.yml builds there but never pushes, and the fork gets a GitHub Release. Locally,
`act -n -W .github/workflows/release.yml push` validates the workflow, and step 4 runs its scripts.

## Not yet

- Image signing (cosign). The images carry SBOM and provenance attestations (BuildKit) since VM-61.
- Release bundles of the native install (`scripts/native-bundle.sh`) are not attached yet.
