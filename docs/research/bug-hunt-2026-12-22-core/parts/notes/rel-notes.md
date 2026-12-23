# Notes, area `rel`: updates, native install, release and gate scripts (third run)

The hunter was cut off by the account's usage limit before it wrote its notes. The lists below come from its commands.

## Read, as far as its commands show

"Opened" does not mean "finished": treat these files as started.

- `packages/master/src/updates`: digest, release-check, smoke, status, whats-new
- `packages/master/src/tools`: latest, list, migrate, preinstall, updates
- `packages/master/src/packages`: service
- `packages/cli/src`: self-update
- `packages/shared/src`: native-bundles
- `.`: install.sh
- `images/native`: install.sh
- `images/vibemachine`: healthcheck.sh, Dockerfile
- `scripts`: gate.sh, github-release.sh, install-it.sh, native-install-it.sh, native-macos-check.sh, native-user-it.sh, e2e-select.mjs, known-slow.mjs, migrations-check.mjs, release.mjs, test-rerun.mjs, test-workers.mjs, vitest-sequencer.mjs

## Read, no defect found (fourth run, the lead)

- `.github/workflows/release.yml`, `nightly.yml`, `images.yml` (metadata, retag, bundles, pre-release); `scripts/image-release.mjs`,
  `image-retag.mjs`, `github-release.sh` (besides its candidate), `release-bundles.sh`, `changelog-develop.sh`,
  `prune-nightlies.sh`, the tag order in `release.mjs`.
- Dropped: finishing an older failed release moves `latest` back. `docs/RELEASING.md` says so and tells the owner not to.

## Not reached

Files of the area its commands never opened:

- `packages/master/src/packages`: nixpkgs
- `images/vibemachine-run`: entrypoint.sh, Dockerfile, vibem-clone.mjs
- `images/vibemachine`: entrypoint.sh, prune-deploy.sh
- `images/vibemachine-test-machine`: Dockerfile
- `scripts`: backup-it.sh, changelog-develop.sh, clean-docker-it.sh, cluster-it.sh, compose-smoke.sh, docker-target-it.sh, gitea-it.sh, host-it.sh, image-build.sh, image-smoke.sh, install-macos-check.sh, it-docker.sh, k8s-target-it.sh, native-bundle-darwin.sh, native-bundle.sh, native-macos-it.sh, native-systemctl-shim.sh, ntfy-it.sh, portainer-it.sh, probe-it.sh, proxy-it.sh, prune-nightlies.sh, qemu-check.sh, release-bundles.sh, release-compose-it.sh, run-image-smoke.sh, run-image-uid-check.sh, ssh-it.sh, account-palette.mjs, build-info.mjs, design-tools-check.mjs, docs-glossary.mjs, docs-links.mjs, docs-screenshots.mjs, docs-ui-paths.mjs, flaky-registry.mjs, git-proxy-load.mjs, image-release.mjs, image-retag.mjs, it-services.mjs, latin1-dist.mjs, license-check.mjs, nightly.mjs, perf-budget.mjs, proxy-check.mjs, public-tree-check.mjs, secret-scan.mjs, seed-ui.mjs, tree-files-check.mjs, tsc-build.mjs
- `.github/workflows`: ci.yml
