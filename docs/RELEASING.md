# Releasing VibeMachine

A release is a git tag `vX.Y.Z` on `main` that equals the version in `package.json`. Pushing the tag publishes the
multi-arch images to GHCR (`.github/workflows/images.yml`) and then a GitHub Release whose notes say what changed
since the previous release (`.github/workflows/release.yml`, [Release notes](#release-notes)). install.sh installs the latest GitHub Release by default, and masters on
the `stable` update channel offer it in Settings > Updates (the `prerelease` channel offers it too).

Pushing a release tag is public and cannot be taken back once images and the release are out. Agents prepare a
release up to the tag and ask the owner; only the owner (or an agent with the owner's explicit approval) pushes it.

## Branches

The flow (owner decision 2026-12-10, task VM-1386): **develop → nightly-tested main → release tag**.

- `develop` is where work lands: runs merge into it (the repos' `merge_to`) and VibeMachine's own test runs gate every
  change (the full gate with e2e). GitHub runs no CI on develop pushes.
- Every night `.github/workflows/nightly.yml` (01:17 UTC, a fallback schedule at 02:47 UTC; by hand: Actions › Nightly
  › Run workflow, `force` to test a tested commit again) runs the full gate on the develop head (`scripts/gate.sh` in CI mode, `VIBEM_GATE_E2E=all`,
  perf off; static checks, unit tests and build + e2e as parallel jobs, VM-1497) as the commit check **`Nightly gate`**
  (the final job, red unless all three succeeded). A head that passed it already is not tested again, a red one is
  (a flaky failure gets its second night); the job summary says why (`scripts/nightly.mjs`). On a night without a gate
  the job still runs and only repeats the earlier result, because GitHub reports a skipped job's check as green: the
  newest `Nightly gate` check of a commit is green only after a green gate. GitHub's schedule is best effort (VM-1563:
  the 2026-12-10 01:00 run started at 14:59, the 2026-12-11 one never ran), so the crons sit off the top of the hour
  and a **fallback** — the second cron, and the master's pipeline **`nightly-dispatch`**
  (`docs/pipelines/nightly-dispatch.yaml`, 05:20 owner time, starts nightly.yml with `fallback: true`) — tests only
  when no Nightly started that night (UTC) on the same develop head yet (a head that moved after the night's run is
  tested, VM-1837).
- `main` is the tested code. The VibeMachine pipeline **`nightly-promote`** (VM-1388,
  `docs/pipelines/nightly-promote.yaml`, no approval) runs as soon as a Nightly on `develop` ends green (its `ci`
  trigger, VM-1845: the `workflow_run` webhook or the master's poll of the Actions API, within ~3 min) and every
  morning at 07:00 owner time as a fallback; it merges into `main` the newest
  of the last 50 `develop` commits whose `Nightly gate` check is green: a fast-forward where `main` has nothing of its
  own, else a merge commit; exactly the checked commit, also when `develop` moved on since the gate (VM-1405: runs
  merge into `develop` all day; the newer commits wait for the next night). No green gate among them leaves `main`
  alone and is no failure (VM-1563): the run succeeds with `promote` skipped, its reason naming the head's gate and
  linking its newest run. A green gate counts while a second Nightly on the same commit still runs. Nobody pushes or merges to `main` by hand; its GitHub ruleset lets only the repo host's GitHub
  App update it. Every push to `main` runs CI (`ci.yml`) and publishes the pre-release images (`images.yml`, below).
- A nightly pre-release **by hand** (VM-1846): the pipeline **`release-nightly`** (`docs/pipelines/release-nightly.yaml`,
  manual, no approval) runs the night's chain at once: it starts nightly.yml on `develop` with `force: true`, waits for
  that run (`wait_ci`, at most 180 min), promotes as `nightly-promote` does (the same gate search and fast-forward) and
  waits for the Images run of `main`'s new head (at most 120 min). It ends with the pre-release tag
  `X.Y.Z-nightly.YYYYMMDD` (the `images` step's output `tags`, also in its log) or fails at the step whose CI run is
  not green, with that run's URL (a red Nightly leaves `main` alone). A day that has its pre-release already gets the
  next `X.Y.Z-nightly.YYYYMMDD.N` (VM-1949; images.yml never moves a tag). The forced
  Nightly's green end also starts `nightly-promote` (its `ci` trigger); both merge the same commit, so the second finds
  it in `main` already and changes nothing. No deploy step: prod is updated by hand.

  ```sh
  vibem pipeline add -f docs/pipelines/release-nightly.yaml -p <project>   # once; the controller applies it after deploy
  vibem pipeline run release-nightly -p <project> --wait
  ```
- A release tags `main` `vX.Y.Z` (the project pipeline **`release`**, `docs/pipelines/release.yaml`; nothing is
  merged) and is the tested main build of that commit, not rebuilt (VM-1589): the tag's Images run copies the
  commit's `sha-<short>` images of both packages to `vX.Y.Z` (+ `latest` for a stable version) byte for byte
  (`scripts/image-retag.mjs`: the same digest, the same SBOM and provenance attestations) and fails when the commit
  is not on `main` or has no such build. The images keep the stamp of the nightly they were published as
  (`X.Y.Z-nightly.YYYYMMDD+<sha>`, also their labels); a master running `…:vX.Y.Z` reports `X.Y.Z` as a release
  (`VIBEM_IMAGE` names the tag of that nightly's version), and the release's native bundles are stamped `X.Y.Z`.
  `latest` or a `sha-<short>` reference shows the nightly stamp. The GitHub Release follows (`release.yml`).

So a release is: let the nightly flow carry `develop` to `main` (its version is set already, step 2; notes are
optional, step 3), then start the release pipeline and approve it (step 5). The pipeline tags `main` and moves
`develop` to the next patch.

## Versions

- `X.Y.Z`: a stable release. It gets the image tags `vX.Y.Z` and `latest`, and the GitHub Release is marked latest.
- `X.Y.Z-rc.N`: a release candidate. It gets the image tag `vX.Y.Z-rc.N` (no `latest`) and a GitHub pre-release.
  install.sh and the `stable` update channel ignore it; the `prerelease` channel offers it.
- `X.Y.Z-nightly.YYYYMMDD`: the pre-release of a push to `main` (tasks VM-1360, VM-1386), published by
  `.github/workflows/images.yml` (`scripts/image-release.mjs` with `nightlyVersion` of `scripts/nightly.mjs`).
  `X.Y.Z` is `package.json`'s version (VM-1479: `0.5.1` → `0.5.1-nightly.…`, newer than `v0.5.0`, older than
  `v0.5.1`; if `main` still carries a version that is tagged already, its next patch), or the rc's core during an rc
  phase; the date is the build's (UTC). A later main push of the same day is `X.Y.Z-nightly.YYYYMMDD.N` (VM-1949,
  below). Image tags `main`, `nightly`, the
  version and `sha-<short>`; the build stamp is `X.Y.Z-nightly.YYYYMMDD+<short sha>`. Once both images are out the
  job *Nightly pre-release* (VM-1476) tags the commit `X.Y.Z-nightly.YYYYMMDD` (install.sh `--version` and the
  self-update of install.sh installs read the compose files and install.sh by that name) and publishes a GitHub
  pre-release of it (never Latest: the newest stable release stays Latest) with the same files as a release and the
  changes since the previous pre-release as notes ([Release notes](#release-notes)). Nightly tags are immutable
  (VM-1588): a second main push on the same day leaves that day's tag and pre-release untouched and is published as
  `X.Y.Z-nightly.YYYYMMDD.1`, a third as `….2` and so on (VM-1949: N = one above the highest of the day on GitHub;
  the *Release metadata* job names the taken tags in a notice). That job claims the git tag on GitHub before any
  image is built (VM-1964: a plain tag push that fails when the tag exists, the loser of two overlapping main pushes
  takes the next free `.N`), so two main pushes never publish the same version. Each gets its own image tags, git tag, build stamp
  and GitHub pre-release with the changes since the previous pre-release (the day's earlier one). By semver
  `0.5.2-nightly.20261214` < `0.5.2-nightly.20261214.1` < `0.5.2-nightly.20261214.10` < `0.5.2-nightly.20261215`, and
  the master's update check, install.sh (`--version nightly`, `--update`) and `vibem self-update` order them so. A
  re-run of a commit that has one of the day's tags publishes that tag again. Masters on the `prerelease` channel
  offer the newest with its notes.
  The newest 14 nightlies are kept (a `.N` pre-release counts as one of them): `scripts/prune-nightlies.sh` (same job) deletes older nightly pre-releases with
  their git tags, and older nightly tags without a pre-release (`VIBEM_NIGHTLY_KEEP`, `DRY_RUN=1` to see what it
  would delete); releases, rcs and the images on GHCR stay. The moving git tag `nightly` of earlier builds is gone
  (the image tag `nightly` stays).
- **Version flow (VM-1479):** `develop`'s `package.json` always carries the version the next release gets. The
  release pipeline tags `main` `vX.Y.Z` and then moves `develop` to `X.Y.(Z+1)` (step `next-version`), so after
  `v0.5.0` develop is `0.5.1`, its nightlies are `0.5.1-nightly.…` and the next release is `v0.5.1`. Nobody bumps a
  patch by hand. A minor or major version is the owner's choice: the pipeline **`set-version`**
  (`docs/pipelines/set-version.yaml`, owner approval) sets `develop` to the given version, refused unless it is a
  valid version higher than `develop`'s (so never behind the last release); a later release then leaves `develop`
  alone when it is ahead already.

  ```sh
  vibem pipeline run set-version -p vibe-machine --var VERSION=0.6.0 --wait
  ```

- Pre-1.0: bump Y for a release with new features or breaking changes, and Z for fixes only. Deprecations follow
  `docs/COMPATIBILITY.md`.
- install.sh's one line installs the latest release
  (`https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh`, every release carries
  install.sh), never `main`; a nightly or rc installs by its tag (`--version X.Y.Z-nightly.YYYYMMDD`, `--version
  nightly` = the newest nightly pre-release).

## Steps

1. **Start from a green `develop`.** The gate must pass on the release commit (`scripts/gate.sh`,
   `VIBEM_GATE_E2E=all`); its `Nightly gate` check decides whether it reaches `main` (step 5).
2. **The version** is `develop`'s already ([Version flow](#versions)): the root `package.json`, every
   `packages/*/package.json` and `VERSION` in `packages/shared/src/constants.ts`, always equal
   (`packages/master/src/build-info.test.ts` checks it; `scripts/build-info.mjs` reads the root's). For a minor or
   major release run `set-version` first; `v=$(node -p "require('./package.json').version")` below.

3. **Release notes (optional).** Without a CHANGELOG.md section for the version the Release workflow generates the
   notes since the previous release ([Release notes](#release-notes)) and commits that section to develop. Write
   upgrade notes (removals, breaking changes, manual steps) under `## Unreleased` any time; they go on top of the
   generated notes. To curate the whole section instead, generate it with the done tasks' titles and edit it:

   ```sh
   vibem task ls --status done --all --json > /tmp/done-tasks.json
   node scripts/release.mjs changelog --tasks /tmp/done-tasks.json --to origin/main --write   # package.json's version
   $EDITOR CHANGELOG.md
   node scripts/release.mjs notes                                           # what the release notes will say
   ```

   A hand-written section is used as it is.

   **Screenshots (optional).** When the UI changed visibly, refresh the README and docs screenshots from a seeded demo
   master (VM-2118): `pnpm build && node scripts/docs-screenshots.mjs`, look at the images and commit `docs/images/`.
4. **Check the release files locally.** This fails on a tag that is not the package version, exactly as the
   workflow does, and shows the notes it would publish:

   ```sh
   git tag v$v                    # local only, not pushed
   node scripts/release.mjs assets --tag v$v --out /tmp/release
   TAG=v$v DRY_RUN=1 scripts/github-release.sh /tmp/release
   (cd /tmp/release/assets && sha256sum -c SHA256SUMS)
   git tag -d v$v
   ```

5. **Let `develop` reach `main`.** The next `Nightly gate` tests the `develop` head and `nightly-promote` carries it to
   `main` the morning after (by hand: Actions › Nightly › Run workflow, then `vibem pipeline run nightly-promote -p
   vibe-machine --wait`). Its pre-release images on GHCR
   (`X.Y.Z-nightly.YYYYMMDD`) are what the release will be. Once `main` has the version, **start the release
   pipeline**: the Run button of `release` on the project's Pipelines page, or `vibem pipeline run release -p
   vibe-machine --wait` (the controller may start it on the owner's request). The owner approves the card in the
   inbox; nothing runs before that. The pipeline (`docs/pipelines/release.yaml`) runs on the master through the
   project's repo host (the GitHub App `github-hq`), never pushes `main`, and stops at the first failed step:

   | Step          | What it does                                                                                       |
   | ------------- | -------------------------------------------------------------------------------------------------- |
   | `version`     | reads `version` of `package.json` on `main` (git `read_file`)                                      |
   | `new-version` | refuses a version whose tag `v<version>` exists already (git `check_tag`): bump it on develop first |
   | `main-green`  | every CI check of the `main` head is green (git `check_ci`); red or still running = stop           |
   | `tag`         | tags exactly that checked `main` commit `v<version>`, annotated `VibeMachine v<version>`           |
   | `next-version` | moves `develop` to the next patch in every version file, one commit (git `set_version`, VM-1479); nothing when `develop` is there or beyond |

   The tag on GitHub starts images.yml and release.yml (step 7). Before an approval, `vibem pipeline test release
   -p vibe-machine` shows what a run would do now: the version it reads, whether the tag is free and the CI state of
   `main`. A failed run changes nothing; after a failed `tag` (e.g. a ruleset refused it) fix the cause and rerun the
   run from `tag` (`vibem pipeline rerun <run>` starts at the failed step), which tags the same checked commit even
   when `main` moved meanwhile. A failed `next-version` (the tag is out) is rerun the same way, or `develop` is set
   with `set-version`; until then a nightly of the released version is numbered as the next patch anyway.

   Set up once per project (after the GitHub cutover, the App on the bypass list of `main`'s ruleset and allowed to
   create `v*` tags):

   ```sh
   vibem pipeline add -f docs/pipelines/nightly-promote.yaml -p vibe-machine
   vibem pipeline add -f docs/pipelines/release.yaml -p vibe-machine
   vibem pipeline add -f docs/pipelines/set-version.yaml -p vibe-machine
   vibem pipeline test nightly-promote -p vibe-machine
   vibem pipeline test release -p vibe-machine
   ```

   After a change of the files, update the saved pipelines (`vibem pipeline set <name> -f <file> -p vibe-machine`): release.yaml got
   `next-version` with VM-1479.

   Earlier releases merged `develop` into `main` as part of the release (VM-1361).

6. **By hand** (only when the pipelines cannot run, owner). GitHub is the repo itself (`origin` =
   `https://github.com/vibemachine-hq/vibemachine.git`): tag the already-promoted `main` commit and push only the tag,
   with the owner's own GitHub login:

   ```sh
   git fetch origin main && git checkout main
   git tag -a v$v -m "VibeMachine v$v" && git push origin v$v
   ```

   `main`'s ruleset lets only the App and the bypass list update it; the tag push needs no bypass. The workflows run
   on GitHub only.

7. **Watch the workflows.**
   - **Images** copies the commit's `sha-<short>` images to `vX.Y.Z` (+ `latest`) on GHCR (job *Release …*, a
     minute; nothing is built) and cuts the native bundles.
   - **Release** checks the tag, writes the notes, waits for that Images run, then creates the GitHub
     Release with `install.sh`, `docker-compose.yml`, `docker-compose.release.yml`, the native bundles
     `vibemachine-<version>-linux-{amd64,arm64}.tar.gz` + `.sha256` (job *Native bundles* of that Images run, VM-1484;
     nightlies get them too) and `SHA256SUMS` over all of them. If the images
     fail, no release is created: [finish it](#finish-a-failed-release) without a new tag. A rerun replaces the notes and assets of
     an existing release. Generated notes then go into develop's CHANGELOG.md (step *CHANGELOG.md on develop*, a
     commit `docs(changelog): vX.Y.Z release notes` by `github-actions[bot]`); if that push is refused, rerun the job
     or add the section by hand from the release body.
8. **Check the result.**
   - `curl -fsSL https://raw.githubusercontent.com/vibemachine-hq/vibemachine/v$v/install.sh | sh -s -- --version v$v`
     on a clean machine, or `scripts/install-it.sh` (it installs the GHCR images of `v<package.json version>`).
   - `docker pull ghcr.io/vibemachine-hq/vibemachine:v$v` works anonymously on amd64 and arm64.
   - A master on the previous release shows the update in Settings > Updates (Check now) with the command that
     installs it; that command (install.sh --update, or the deployment's own) finishes healthy.

## Finish a failed release

The tag is out but the Images or the Release workflow failed: never move or re-push the tag. Finish it in this order,
Images before Release. Every step may be repeated: the image copy is byte for byte, and an existing release gets its
notes and assets replaced.

- **Re-run** (GitHub › Actions, or `vibem ci rerun <run id> --failed`): *Re-run failed jobs* on the tag's Images run; once it is green, *Re-run failed jobs* on
  its Release run (started earlier it fails again, or waits if the Images re-run is already going). It uses the
  workflows and scripts of the tag. The bundles of the first attempt are kept for 3 days; later use *Re-run all jobs*
  or the dispatch.
- **Dispatch** (also from VibeMachine, needs `integrations.ops_write`: controllers): start Images on the tag, then
  Release with the tag as its input:

  ```sh
  vibem ci run images.yml --ref vX.Y.Z --wait
  vibem ci run release.yml --ref develop --input tag=vX.Y.Z --input dry_run=false --wait
  ```

  Skip the first line when the tag has a green Images run less than 3 days old. The Release run takes its publish
  scripts from `develop`, so a fix merged after the tag applies (VM-2219); the release files and notes are the tag's.
  Images always runs the tag's own scripts.

A failed macOS bundle job (*Native bundle darwin (…)*) alone does not hold a release back (VM-2391): it goes out with the
images and the Linux bundles, and the Release run shows a warning per missing bundle. To add them later, re-run the
failed job of the Images run until it is green, then the Release run (*Re-run all jobs*, or the dispatch).

Both set `latest` (the image tag and the GitHub Release) to this version: do not finish a stable release this way once a
newer one is out.

The image copy reads each tag back up to 6 times, 5 s apart, and logs both digests and manifest types: GHCR can
answer a read right after the push with the tag's previous digest (v0.5.3: `latest` still showed v0.5.2). If it still
fails, compare `docker buildx imagetools inspect ghcr.io/vibemachine-hq/vibemachine:vX.Y.Z` with `:sha-<short>`.

## Release notes

Every release and pre-release says what changed (task VM-1477): a release since the previous release (all nightlies
in between together), a nightly since the previous pre-release. One generator makes them, `scripts/release.mjs`:

```sh
node scripts/release.mjs changes --to v0.5.1                  # since v0.5.0
node scripts/release.mjs changes --to 0.5.2-nightly.20261214  # since the nightly (or release) before it
node scripts/release.mjs changes --from v0.5.0 --to origin/main [--tasks /tmp/done-tasks.json]   # any two refs
```

- **What goes in:** the commits of `from..to` without merges. A task key is one entry, named by its first commit of
  the highest group (or by the task's title with `--tasks`); commits without a key are one entry each.
- **Groups:** Security (`security` type or scope, or a task labelled `security`), Features (`feat`, or a `feature`
  task), Fixes (`fix`, `perf`, or a `bug` task), Other (docs, refactors, chores and non-conventional subjects).
  Internal work — `test`, `ci` and `style` commits, and commits whose scopes are only `ci`, `e2e`, `test`, `gate`,
  `lint`, `release` or `changelog` — is not listed, only counted in a closing line ("Also 15 internal changes").
- **Previous tag:** without `--from`, a release `vX.Y.Z` starts at the newest older `vX.Y.Z`; a pre-release
  (`X.Y.Z-nightly.YYYYMMDD` or `vX.Y.Z-rc.N`) at the newest older tag of any of these kinds, so the first nightly
  after a release lists what came since the release. Without `--to`: `HEAD`, since the newest release tag.
- **Where they appear:**
  - the GitHub Release body (`release.mjs assets` in `release.yml`): the version's hand-written CHANGELOG.md section
    if there is one, else the generated notes with the `## Unreleased` notes on top;
  - CHANGELOG.md: the generated section is committed to develop after the release (`scripts/changelog-develop.sh`);
    the Unreleased notes it carried leave `## Unreleased`, notes added there later stay;
  - a nightly pre-release body: `release.mjs assets --tag X.Y.Z-nightly.YYYYMMDD` (images.yml, job *Nightly
    pre-release*) writes the notes since the previous pre-release;
  - the master: Settings › Updates & backups and `vibem system update check` show the offered version's notes (its
    GitHub release body; a nightly without a pre-release: the commit subjects since the running build), and the
    Updates inbox item shows their first 12 lines.

## Dry run

Actions > Release > Run workflow with an existing tag and `dry_run` on (the default) runs the checks and prints the
notes, the `gh release create` command and `SHA256SUMS`, and publishes nothing. On a fork, pushing a tag runs the
whole thing against the fork. images.yml builds there but never pushes, and the fork gets a GitHub Release. Locally,
`act -n -W .github/workflows/release.yml push` validates the workflow, and step 4 runs its scripts.

## Not yet

- Image signing (cosign). The images carry SBOM and provenance attestations (BuildKit) since VM-61.
- Release bundles of the native install (`scripts/native-bundle.sh`) are not attached yet.
