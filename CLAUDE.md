# CLAUDE.md — VibeMachine (rules for agents building it)

## What this is
VibeMachine: self-hosted platform for autonomous development by Claude Code and Codex agents on your own
machines (master + nodes, Docker/host runtime, inbox, controllers). Read in this order: `README.md`, `docs/SPEC.md`,
`docs/ROADMAP.md`, `docs/API.md`, `docs/DECISIONS.md`, and for UI work `docs/DESIGN.md`.
The backlog lives in VibeMachine itself (tasks `VM-<n>`); use `vibem` (tasks, handoffs, memory, inbox) in runs.
Host-specific operating rules of a particular installation are not part of this repo: when a private companion
checkout is mounted at `internal/`, read its `HOST-RULES.md` before touching services, ports or containers.

## Layout
```
packages/shared  packages/master  packages/node  packages/cli (bin: vibem)  packages/web  packages/agent-adapters
images/vibemachine  images/vibemachine-run  docker-compose.yml  scripts/gate.sh  docs/
```

## Commands
- pnpm via corepack (on PATH in the `vibemachine-run` image since task VM-89; elsewhere `corepack enable --install-directory ~/.local/bin` if `pnpm` is missing; no sudo needed). Node 22. Package caches persist per project in `/vibem/cache` inside runs.
- Quality gate: `scripts/gate.sh` = install (frozen lockfile) + prettier check + lint + typecheck + unit tests +
  licence check + secret scan + public-tree deny-list check + tree files check (no core dumps, Python bytecode, task attachments, files > 5 MiB or paths differing only in case, VM-678/VM-636/VM-3018/VM-2173) + migration journal order (`scripts/migrations-check.mjs`,
  `--fix` re-stamps after a merge) + docs UI paths (`scripts/docs-ui-paths.mjs`: every `A › B` path in README, INSTALL*,
  OPERATIONS names a navigation entry / settings section, VM-1667; `scripts/docs-links.mjs`: relative links, images
  and anchors of the docs resolve, VM-2119) + build (`--fast` skips the build) + performance budgets (`pnpm perf`, warns only on > 20 %
  regressions vs `perf/baseline.json`; on a busy node the ms timings are shown as `BUSY`, not judged, and the CLI is
  judged by `cli_node_ratio`, VM-2112; update with `pnpm perf --fast --update-baseline` and give the reason in the
  commit). It runs every step and prints a summary; must be green before a change is merged. `VIBEM_GATE_CI=1` is the
  CI mode of GitHub Actions (`.github/workflows/ci.yml`, VM-60): same steps without e2e and perf unless asked for.
  `VIBEM_GATE_STEPS=install,lint,…` runs only the named steps (VM-1497): CI and the Nightly run the gate as parallel
  jobs (static checks | unit tests | build + e2e) behind one final job that keeps the check name (`Gate`, `Nightly gate`).
- UI e2e (task 73): `pnpm e2e` (after `pnpm build`) — Playwright (`e2e/`, pinned 1.64.1 = the host's cached headless
  Chromium 1248, no download) over every M4 screen at 1280/390 px against seeded throwaway masters (one per worker) on 3101–3119 ports;
  screenshots in `/var/tmp/VibeMachine-shots/e2e/`. Part of the gate in tiers (VM-1437, `scripts/e2e-select.mjs`): the
  default tier `smoke` runs every `@smoke` test plus the tests the change affects (VM-212: map `e2e/affected.json`, diff
  vs the merge base + uncommitted), each once; when the affected tests cannot be told (no web change, shared UI/infra,
  shared types, an unmapped web file, no diff at all — a gate on the merge target itself —, an unknown merge base) it
  runs `@smoke` only, and a smoke tier that lists no test falls back to the full suite. Test runs and merge runs use
  the default tier; `VIBEM_GATE_E2E=all` (the full suite) is the GitHub Nightly gate's, `VIBEM_GATE_E2E=0` skips. The
  summary line of the e2e step names the tier, how many tests ran and why. Without the
  pinned Chromium (run containers) it uses the newest cached one from the node's Playwright tools; `VIBEM_E2E_CHROMIUM`
  overrides (task VM-92).
- Test parallelism (task VM-530): one knob, `VIBEM_TEST_WORKERS`, for vitest workers and the e2e/click-QA Playwright
  workers. Default = the CPUs the run may use (cgroup CPU quota, else `os.availableParallelism()`; at most the run's
  CPU limit `VIBEM_RUN_CPUS` the node sets, VM-1041), at most 3 with less than 10 GiB of memory (the 8 GB board); an
  explicit value overrides it (`node scripts/test-workers.mjs` prints it); at most one per 1.25 GiB above 1 GiB.
  Unit test workers are reused across files (task VM-1490: vitest `isolate: false`) within chunks of
  `VIBEM_TEST_CHUNK_FILES` (40) files, slow files first (`scripts/vitest-sequencer.mjs`); a new chunk starts fresh
  workers, which bounds what tests leak. Files needing a fresh process go in `ISOLATED` (`vitest.config.ts`).
  `VIBEM_TEST_SHUFFLE=<seed>` shuffles chunks and order (vitest's `--sequence.shuffle.files` does not apply).
  New unit tests use the shared `memoryDb` template and fake clocks; build `buildApp()` once per file unless a test
  changes the clock or global config. Use a real master + node or scenario world only for behavior that crosses the
  node channel or starts real processes. Add rights checks as rows in `rights.e2e` / `scope-matrix`; never use fixed
  sleeps. A test file taking over 20 s by itself is a finding to investigate (`pnpm test` notes files over 30 s,
  `KNOWN_SLOW` in `scripts/known-slow.mjs` over 120 s, both stretched by the node's load per CPU up to ×4, VM-2154). Keep files needing a fresh process in
  `ISOLATED` and document why.
  Each e2e worker seeds its own throwaway master on a free 3101–3119 port (`e2e/fixtures.ts`; specs import `test` from
  there), workers are capped by the free test ports. e2e timeouts (test, expect, `test.setTimeout`) are budgets for a
  test alone, stretched by the load factor `VIBEM_E2E_LOAD` (default workers × 3 / CPUs, 1–4: ×3 with 8 workers on 8
  CPUs; task VM-560); an explicit `{ timeout }` is written `loadMs(ms)` (lint refuses a bare number in `e2e/`, VM-1215); `settle()` waits for a quiet page (`quiet()` in `e2e/fixtures.ts`: no fetch in flight, no
  transition running), never a fixed sleep. Suites run once and only failures rerun once (`pnpm test` reruns
  failed files, Playwright `retries: 1`): passing on the rerun = **flaky**, shown in the output and the gate summary —
  file or update a flaky-test task, never ignore it; failing again = a real failure. Inside runs the gate reports
  flaky tests to the registry itself (`vibem test flaky`, VM-1669/1670: the 2nd occurrence files one `flaky` task);
  a test the owner quarantined (`vibem test quarantine`) still runs and prints `quarantined: failed` without failing
  the step (CI: `VIBEM_QUARANTINE_FILE`; `VIBEM_FLAKY_REGISTRY=0` turns the registry off).
- Single steps: `pnpm build` · `pnpm test` (vitest via `scripts/test-rerun.mjs`, root `vitest.config.ts`) · `pnpm lint` · `pnpm typecheck` ·
  `pnpm format` / `pnpm format:check` · `pnpm license:check`.
- Docs screenshots (task VM-2118): `node scripts/docs-screenshots.mjs [screen…]` (after `pnpm build`) seeds a throwaway
  demo master (seed-ui + docs touches) on a 3101–3119 port and rewrites `docs/images/` (dark at 1440/390 px, the
  README hero and dashboard also light; `docs/SCREENSHOTS.md` shows them). Look at the images before committing.
- Image build (task VM-920): `scripts/image-build.sh [-t <tag>]` builds `vibemachine:dev` from this tree with its build
  stamp (check it with `scripts/image-smoke.sh vibemachine <tag> --commit <sha> --version <ident>`). Inside runs
  (~4 min) the run's Docker proxy allows no BuildKit session and no privileged buildx builder and caps a build at
  `docker_in_run.mem_limit_mb`, so the script builds there with the classic builder from a classic copy of the
  Dockerfile, one package at a time, a Node heap of `VIBEM_IMAGE_BUILD_HEAP_MB` (1792) and without the type check
  (`VIBEM_BUILD_NOCHECK=1`, `scripts/tsc-build.mjs`, VM-1933; `VIBEM_IMAGE_BUILD_CHECK=1` keeps it). It also tags
  `vibem-test-vibemachine:<run id>` instead of the node's shared `vibemachine:dev`; give that tag to the ITs
  (`VIBEM_IT_CLUSTER_IMAGE`, `VIBEM_IT_BACKUP_IMAGE`, `VIBEM_IT_PROXY_IMAGE`, `VIBEM_IT_BUNDLE_IMAGE`,
  `native-bundle.sh --image`).
- Release compose (task VM-1331): `scripts/release-compose-it.sh` starts `docker-compose.yml` +
  `docker-compose.release.yml` as `vibem-test-release[-<run>]` (no socket, master role) from the GHCR images of
  `v<package version>` (`VIBEM_IT_RELEASE_TAG`) or, before they are published, a local master image
  (`VIBEM_IT_RELEASE_IMAGE`, tagged as a fake registry) and a stand-in run image (`VIBEM_IT_RELEASE_RUN_IMAGE`); checks
  no build, a healthy master on the release image and the release run image pulled. Runs inside runs too.
- Installer (task VM-1332): `scripts/install-it.sh` runs `./install.sh` against this tree's compose files (file://)
  as `vibem-test-install[-<run>]` in a temp dir: the error checks, install (URL + setup code), re-run, owner setup,
  `--uninstall` (data kept), `--purge`, `--from-source --no-start`, a `--role node` install that joins it (VM-1333); `VIBEM_IT_INSTALL_IMAGE` / `_RUN_IMAGE` as in
  `release-compose-it.sh` until the GHCR images exist. Runs inside runs too (~2 min).
- Git proxy load (task VM-857): `node scripts/git-proxy-load.mjs [--clones 1,4,8] [--limits 0,4] [--json f]` (after
  `pnpm typecheck` or a build: it imports `packages/master/dist`) clones this repo N times in parallel through the
  proxy and prints the proxy's RSS/CPU, the upstream's and the durations.
- Image/compose smoke (M0 acceptance): `scripts/compose-smoke.sh` builds `vibemachine:dev`, starts the master
  profile as `vibem-test-compose` on port 3119, checks `/api/v1/health` and tears it down.
- Published images (task VM-61): `.github/workflows/images.yml` builds both images natively on GitHub amd64/arm64
  runners, smoke-tests each arch by digest (`scripts/image-smoke.sh vibemachine|vibemachine-run <image> [--arch a]
  [--commit sha] [--version ident]`, works in runs too: no published port) and pushes multi-arch manifests to
  `ghcr.io/vibemachine-hq/*` (tags from `scripts/image-release.mjs`).
- Releases (task VM-1335): `docs/RELEASING.md`. `node scripts/release.mjs changelog|notes|assets` (CHANGELOG.md section
  from commits + done tasks; release notes; release files + SHA256SUMS), `.github/workflows/release.yml` on a pushed
  `vX.Y.Z` tag (waits for images.yml, `scripts/github-release.sh`). Agents never push a release tag: the owner does.
- Git provider integration (task 14): `scripts/gitea-it.sh` starts a throwaway `vibem-test-gitea` (512 MB, port 3118),
  runs `packages/master/test/gitea.it.test.ts` and the `gitea` adapter contract (`gitea.contract.test.ts`, VM-828; `VIBEM_FIXTURES_RECORD=1`
  re-records its fixtures) against it (an admin and a regular user; the regular user's run clones
  through the master's read proxy, VM-238) and removes it. Gitea delivers its webhooks back to the test's master (VM-14: the
  run container's address on the service network, `VIBEM_IT_GITEA_CALLBACK_HOST`; skipped on the host with Docker);
  commit-status webhooks need Gitea ≥ 1.23 (`VIBEM_TEST_GITEA_IMAGE=gitea/gitea:1.24`). Without Docker
  (run containers) `VIBEM_TEST_GITEA_BIN=<gitea binary>` runs the binary in a temp dir instead (task VM-178).
- Forgejo (task VM-829): the `forgejo` adapter contract replays `fixtures/integrations/forgejo-*.json` in the gate;
  `VIBEM_FIXTURES_RECORD=1 node scripts/it-services.mjs run forgejo -- pnpm vitest run
  packages/master/test/forgejo.contract.test.ts` re-records them against a throwaway Forgejo
  (`VIBEM_TEST_FORGEJO_IMAGE`, default `codeberg.org/forgejo/forgejo:9`; runs inside runs too).
- GitHub/GitLab/Bitbucket adapters (VM-830/831/1160): contracts replay `fixtures/integrations/github-*.json` /
  `gitlab-*.json` / `bitbucket-*.json` (synthetic until re-recorded). Live: `VIBEM_IT_GITHUB_TOKEN`/`_SCOPED_TOKEN`/`_OWNER`
  for GitHub; `VIBEM_IT_BITBUCKET_USER`/`_TOKEN`/`_SCOPED_TOKEN`/`_WORKSPACE` for Bitbucket Cloud; GitLab CE only
  heavy, on demand (`node scripts/it-services.mjs run gitlab --heavy -- pnpm vitest run packages/master/test/gitlab.contract.test.ts`
  on a machine or from a runbook that fits it); `VIBEM_FIXTURES_RECORD=1` re-records.
- SSH remotes (task 323): `scripts/ssh-it.sh` builds `vibem-test-sshgit:dev` (alpine sshd + git), starts a throwaway
  `vibem-test-ssh` (64 MB, port 3117), runs `packages/node/test/ssh.it.test.ts`, `packages/master/test/ssh-bridge.it.test.ts` and the pipeline ssh steps
  (`packages/master/test/pipeline-ssh.it.test.ts`, VM-848) against it and removes it; in runs also the ssh/http steps
  `via_node` in a local `vibemachine-run` image on the sshd's network (`pipeline-via-node.it.test.ts`, VM-1151;
  `VIBEM_IT_RUN_IMAGE` overrides the image).
- Pipeline docker steps (task VM-849): `VIBEM_IT_NODE=<node> scripts/docker-target-it.sh` (or
  `VIBEM_IT_TEST_MACHINE=<id>`) needs a test machine (below): `docker:dind` (1 GiB) in it with TLS on 2376 and sshd on
  2222, then `packages/master/test/pipeline-docker.it.test.ts` (deploy, failed deploy, rollback to the recorded image,
  over TLS and SSH; a changed host key) runs the docker target's commands in the machine; dind is removed after it.
- Pipeline portainer steps (task VM-850): `VIBEM_IT_NODE=<node> scripts/portainer-it.sh` (or `VIBEM_IT_TEST_MACHINE=<id>`)
  starts Portainer CE 2.21.5 (512 MB) in a test machine with a throwaway admin and API token, then
  `packages/master/test/pipeline-portainer.it.test.ts` (create + rollback removes it; update, failed update, rollback to
  the previous stack file); Portainer is removed after it.
- Pipeline kubernetes steps (task VM-851): `VIBEM_IT_NODE=<node> scripts/k8s-target-it.sh` (or `VIBEM_IT_TEST_MACHINE=<id>`)
  downloads k3d/kubectl/helm into a test machine, starts a k3d cluster (one k3s server, 1200 MB) and runs
  `packages/master/test/pipeline-kubernetes.it.test.ts` (manifests with a kubeconfig, Helm with a bearer token: deploy,
  rollout wait, a rollout that never finishes, rollback); the cluster is deleted after it (~2 min of tests).
- Test devices (task VM-3120): `scripts/test-devices-it.sh` starts `vibem-test-devices` (256 MB: Debian's adbd and sshd)
  and runs `packages/master/test/test-devices.it.test.ts`: an Android (ADB) and an SSH device registered, held and used
  through the real CLI. Inside runs only; needs `adb` and `ssh` (`vibem tool add android-tools`). Accepting a key and
  pairing need a real Android device.
- Host runtime (task 466): `scripts/host-it.sh` runs `packages/node/test/host.it.test.ts` against the host's real systemd
  (needs `sudo -n`; units `vibem-run-it-*`, 48–128 MB, stopped and reset afterwards).
- Provisioning probe (tasks 420/503/504): `scripts/probe-it.sh` builds the probe for this arch and
  `vibem-test-systemd:dev` (Debian + systemd), boots `vibem-test-probe` (256 MB, private cgroup namespace) and runs
  `packages/master/test/probe-systemd.it.test.ts` (bootstrap line → probe service → session-bound root commands);
  `VIBEM_IT_DOCKER=1` also enables `packages/master/test/bootstrap.it.test.ts` (the script in a plain container).
- TLS proxy (task VM-13): `scripts/proxy-it.sh` starts a master from `vibemachine:dev` and Caddy
  (`images/proxy/Caddyfile`, `caddy:2.8.4-alpine`, 64 MB) on a throwaway `vibem-test-proxy` network (fixed subnet, the
  proxy trusted by `VIBEM_TRUSTED_PROXIES` like `docker-compose.proxy.yml`) and checks from a third container: http →
  https, HSTS, login required, a `Secure` cookie, the client address and a WebSocket upgrade. Runs inside runs too.
- ntfy channel (task 289): `scripts/ntfy-it.sh` starts a throwaway `vibem-test-ntfy` (64 MB, port 3116), runs
  `packages/master/test/ntfy.it.test.ts` against it and removes it.
- Backups (task VM-6): `scripts/backup-it.sh` starts a master from `vibemachine:dev` with this tree's build copied in
  (`vibem-test-backup-a`, 384 MB, port 3113 on the host), takes a backup through the API, restores it with
  `vibem-master restore` into a fresh container (`…-b`) and checks project, task, secret, token and built-in git refs;
  runs inside runs too (network of its own, containers by name). `VIBEM_IT_BACKUP_NO_BUILD=1` skips `pnpm build`.
- Native install (task VM-582): `scripts/native-bundle.sh [--image vibemachine:dev]` cuts the release bundle;
  `scripts/native-install-it.sh` installs it in plain Debian containers (`vibem-test-native-a/b`, 768 MB): master
  healthy, node joins as its own user, upgrade keeps data, `vibem self-update` + rollback (VM-583, units through the
  test-only `scripts/native-systemctl-shim.sh`; the bundle gets this tree's build: `pnpm build` first), uninstall/purge. Runs inside runs too; systemd start itself
  needs a systemd machine. `scripts/native-user-it.sh` (VM-1665, ~30 s) checks the service user paths of `install.sh`
  (default `vibemachine`, docker group, `--user root` / `--allow-root-runs`, moving a root install) from a stub bundle
  in Debian and Alpine containers (256 MB). macOS (VM-2168): `scripts/native-bundle-darwin.sh` builds the darwin bundle
  from source on a Mac and `scripts/native-macos-it.sh <bundle>` installs it for real (LaunchAgent + LaunchDaemon,
  `--update`, `--uninstall --purge`; the `Native bundle darwin` jobs of images.yml); on Linux
  `scripts/native-macos-check.sh` / `install-macos-check.sh` cover the macOS paths with stand-ins.
- Clean OS install check (task VM-1336): `VIBEM_IT_INSTALL_IMAGE=<master image> VIBEM_IT_INSTALL_RUN_IMAGE=<run image>
  scripts/clean-docker-it.sh [debian:trixie ubuntu:24.04]` runs `install-it.sh` inside fresh
  OS containers (512 MB, Docker's CLI + Compose from download.docker.com) against this Docker engine (in runs through a
  TCP forwarder to the run's socket; no privileged containers, ~7 min); `VIBEM_IT_CLEAN_PLATFORM=linux/arm64` for the
  OS under QEMU. Without the image variables it installs the GHCR images of v<package version>.
- Cluster (task VM-265): `scripts/cluster-it.sh` starts a throwaway master (`vibem-test-cluster-master`, 384 MB, port
  3114) and the nodes of `packages/master/test/cluster.it.test.ts` (256 MB each) from `vibemachine:dev` with this
  tree's build copied in (no image build, no bind mounts; a base image whose node_modules lack a dependency of the tree
  is refused up front with the newest local image that has them, VM-796), joins them with the CA pin and removes everything on exit;
  it runs in runs with `docker_in_run` too (network of its own, containers by name). The nodes have no Docker: their
  runs use the node's test-only replay mode (`VIBEM_TESTING=1` + `VIBEM_TEST_FAKE_RUNTIME=<transcript.jsonl>`, task
  VM-266; refused without the first) — a recorded Codex transcript in an empty workspace, no provider calls.
  `VIBEM_TEST_FAKE_RUNTIME=scripted` (VM-1546) instead runs the testkit's mock CLIs as node child processes in real
  cloned workspaces (`replay-dev`: commit, push through the git proxy, `vibem task review`; `replay-test`: `vibem task
  verify`; `VIBEM_TEST_SCRIPTED_<MODE>` overrides): dev run → merge → test run on a joined node without a provider.
  Scenarios: join with the CA pin (a wrong pin → `ca_mismatch`), join tokens ls/rm, placement on a chosen and on a
  free node, a killed node (its run lost after `VIBEM_NODE_LOST_AFTER_S=30`, the task continues on the other node), a node
  update of an old-protocol node to the stand-in published image the master claims (`VIBEM_IMAGE`, VM-1581: VibeMachine
  images come only from GHCR, nodes never build them).
  **Node tasks are verified with it, and it runs only for node work** (owner decision 2026-11-30): tasks labelled
  `nodes` or in a nodes lane, or changes under `packages/node/**`, `packages/master/src/nodes/**`,
  `packages/master/src/runs/placement*`, `packages/master/src/runs/resources*`, `packages/cli/src/commands/nodes.ts`
  or the Nodes pages — never in the default gate or unrelated test runs.
  `VIBEM_IT_FOREIGN_ARCH=amd64` (task VM-198) adds an amd64 node (`…-node-amd64`, 768 MB): a plain amd64
  `node:22-bookworm-slim` with `vibemachine:dev`'s `/app/master` and this tree's overlay copied in (no image build;
  the base is pulled once and kept) joins with the CA pin, shows arch `amd64` and finishes a replayed run. On the arm64
  host it runs under QEMU (rule 4's test-only allowance; the owner's one-time binfmt setup is in `CONTRIBUTING.md`; `scripts/qemu-check.sh` probes it);
  emulation is probed through Docker and the scenario skipped with a message when it is missing — and when emulated on
  a kernel without 4 KiB pages (the Pi 5 default: V8 aborts under qemu-user).
  `VIBEM_IT_CLUSTER_FILTER=foreign` runs only that test. Same rule: only for node work.
- Integration test kit (task VM-822, SPEC §17.44.9): `node scripts/it-services.mjs ls | up <svc…> | run <svc…> --
  <cmd> | down --all` starts self-hosted services (Gitea, Forgejo, registry:2, ntfy, Conduit, Mailpit, Vault, Portainer,
  sshd; GitLab with `--heavy`; dind/kind only on test machines) memory-capped as `vibem-test-<svc>[-<run>]` and hands
  the test `VIBEM_IT_<SVC>_*` env (in runs: own network, container name, native port). Adapters pass
  `packages/master/test/integration-contract.ts` on fixtures recorded with `test/http-fixtures.ts`
  (`VIBEM_FIXTURES_RECORD=1` re-records, scrubbed at record time). Light services (≤ 512 MB) may run in any run that
  needs them; the gate starts none. Heavy ones (GitLab CE; `--heavy`) never run in the gate or an ordinary test run:
  on demand from a runbook that reserves them (`vibem runbook add … --reserve-memory 6144 --reserve-pids 4096`; task
  VM-860); in a run the script refuses what does not fit the node-set budget
  (`VIBEM_DOCKER_MEM_MB`/`VIBEM_DOCKER_MAX_PIDS`). Live smoke of cloud providers runs on the master:
  `vibem integration smoke` (test-account tokens `SMOKE_*` in the vault; never in the gate).
- Inside runs (task VM-109): with `docker_in_run` on, `gitea-it.sh`, `ssh-it.sh` and `ntfy-it.sh` run in the run
  itself (`scripts/it-docker.sh`: the service gets a network of its own, listens on the test port and is reached by
  container name `vibem-test-<suite>-<run id suffix>`; published ports would bind to the host only). They need the
  `docker` CLI (`vibem tool add docker-client`). A handoff must not call them host-only. `probe-it.sh` and
  `compose-smoke.sh` stay host-only: they bind-mount host paths (the probe binary; the host Docker socket and data
  dirs), which the run's Docker proxy refuses, and the probe boots systemd as PID 1.
- Test machines (task VM-534): where the owner allowed them (node `runtime.allow_test_machines`, project
  `test_machines.enabled`), a run gets a throwaway privileged machine with systemd and its own dockerd from a node:
  `vibem test-machine create --node <n>`, `vibem test-machine exec <id> -- <script>`, `vibem test-machine cp <local-file> <id>:/path` (or reverse), `vibem test-machine rm <id>`
  (file copies stream; scripts up to 8 MiB are sent on stdin; the machine is removed at run end anyway). Use it for install/join checks
  (a fresh machine joining the master, VM-270);
  `probe-it.sh` and `compose-smoke.sh` may later run through one.
- Targeted tests before each commit (`pnpm vitest run packages/<pkg>` or a single file). Dev runs never run e2e, the
  full suite or the gate (VM-1031: their container refuses `playwright test`); test runs do, including the e2e specs
  the dev handoffs name.

## Development rules
- TypeScript strict, ESM, `NodeNext` modules (relative imports end in `.js`). Packages export a `@vibem/source`
  condition pointing at `src/index.ts`, so vitest/vite run on sources without a build; `tsc -b` uses `dist/`.
- Tests live next to the code (`src/**/*.test.ts`); helpers for tests in `packages/<pkg>/test/`.
- Every external dependency (Docker, git provider, provider CLIs, clock, node transport) sits behind an interface
  with a fake for unit tests. Tests never spend provider limits.
- Servers in tests bind ports 3101–3119 only (`freeTestPort()` in `packages/master/test/ports.ts`).
- Small-host limits (the reference dev host is an 8 GB arm64 board): builds with `-j2` / `--workspace-concurrency=2`, test workers at most 3 there (the `VIBEM_TEST_WORKERS` default below 10 GiB; runs with more CPUs use them, see Commands), memory limit on every
  container, tear test stacks down, `df -h /` before big image builds.
- Generated files and merges (VM-1742). `docs/CONFIG.md` is generated from `packages/shared/src/config/meta.ts` and
  `schema.ts` and **never committed** (ignored; the gate's tree files check fails on a committed copy): run
  `pnpm docs:config` to read it locally; the release and nightly workflows generate it and attach it to every release,
  which README links. A merge that stops on it (a branch from before VM-1742 still tracks it) resolves with
  `git rm --cached docs/CONFIG.md`. Other generated files stay committed and are regenerated, never hand-merged:
  `pnpm-lock.yaml` (take the target's version, `pnpm install`), vitest snapshots (`__snapshots__/`: take either side,
  `pnpm vitest run <test> -u`), the migration journal (renumber, `node scripts/migrations-check.mjs --fix`),
  `perf/baseline.json` (take the target's version). The merge rules prompt (`merge-rules`) says the same.
- New dependencies must be permissive (see `scripts/license-policy.json`, `CONTRIBUTING.md`).
- `AGENTS.md` is a symlink to this file (for Codex).

## Hard rules
1. **Leave the host alone.** Never stop, restart or reconfigure services, containers or projects on the host that
   VibeMachine did not start; never touch other projects' directories.
2. **Ports and names.** VibeMachine dev instance: port **3100**; tests use 3101–3119 (check the port is free).
   Docker compose project names, container names, networks and volumes start with `vibem-` (e.g. `vibem-dev`,
   `vibem-test-<suite>`). Never touch containers/volumes without that prefix.
3. **Licences.** VibeMachine is written from scratch: never copy code from copyleft (GPL/AGPL) projects, even ones
   read for ideas. Dependencies must be permissive (MIT/Apache-2.0/BSD/ISC/0BSD); the licence check in the gate
   enforces it. Copied third-party snippets (permissive only) are attributed in `THIRD_PARTY.md`.
4. **Host limits.** Every container you start has a memory limit; tear test stacks down; builds with `-j2`;
   `df -h /` before big image builds/downloads. Images are built natively per architecture. Owner decision
   2026-12-02: **tests** (unit/integration/e2e/IT, in runs too) may run foreign-architecture containers
   (`--platform linux/amd64|arm64`) under QEMU when the node has binfmt registered (check: `scripts/qemu-check.sh
   <platform>`; ITs skip with a clear message when it is missing); production, run and node images are still built
   and run natively, and runs never register binfmt or start privileged containers themselves; node-managed test
   machines with the node's owner opt-in are the exception (task VM-534: `runtime.allow_test_machines` +
   `test_machines.enabled`, `vibem test-machine create|ls|exec|rm`, SPEC §17.43).
5. **Provider usage costs the owner's limits.** Tests use the fake provider / recorded fixtures. Real Claude/Codex
   smoke runs inside containers: only when a task's acceptance requires it, small prompt, low effort, at most a few
   per session. Never bake credentials into images, git, logs or fixtures. Credentials live in the node data dir
   (`accounts/<id>/`, SPEC §17.30), mounted read-write into **one session at a time**; never mount the host's own
   `~/.claude` / `~/.codex` into containers (a read-only mount burnt a Codex refresh token, task 209).
6. **Git provider tests.** Integration tests of the git provider use a throwaway Gitea container
   (`vibem-test-gitea`, memory capped); never create/delete repos or tokens on a real git server from tests.
7. **Git.** Conventional commits referencing the task (`feat(master): tasks API (VM-19)`); a green gate before merge.
8. **Spec is the contract.** If reality forces a change, update `docs/SPEC.md`/`API.md` in the same commit and add
   an entry to `docs/DECISIONS.md`. Owner decisions in `DECISIONS.md` are not reversed.
9. Everything in English: docs, code comments, agent prompts and the UI (English-only, no locales).
10. **Public tree.** This repo is published. No personal names or emails (the only contact is
    `vibemachinehq@gmail.com`), no real LAN addresses or host names (use `gitea.example.com`; `192.0.2.x` in
    docs, examples and UI text, `10.0.1.x` only where a test needs a private address), no installation-specific deploy scripts — those belong in a private companion repo. The gate's
    public-tree check (`scripts/public-tree-check.mjs`) fails on known private values.
11. No long-lived processes via nohup; a dev instance you leave running must be a compose project `vibem-dev`
    with a memory limit.
