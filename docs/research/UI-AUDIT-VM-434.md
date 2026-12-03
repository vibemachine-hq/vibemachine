# UI audit follow-up: the states VM-350 could not cover (VM-434)

Status: DRAFT — audit in progress in run 01M8YZTT (2026-12-03). Findings are filed at the end of the run.

## Question

VM-350 (`docs/research/UI-AUDIT-2026-12.md`, section "Not covered") could not audit states that need a connected node,
a checked-out repo, a fresh install, very long data, time, or other widths. Task VM-434 asks to check each of them at
1280 and 390 px in light and dark (or say why not) and to file the findings as tasks with screenshots, without
duplicates. Round 2 (VM-597, `docs/research/UI-AUDIT-2026-12-03.md`) already covered part of this list; this pass
takes the rest and says, per gap, who covered it.

## Method

- Tree `cff7312e` (main at the start of the run), `pnpm install --frozen-lockfile && pnpm build`.
- Throwaway masters from this build on test ports (`docs/research/ui-audit-vm-434/start-master.sh`; role master,
  scheduler off, owner password set with `reset-password`). No Docker container was started (research run rule).
  - `:3101` **bulk**: `scripts/seed-ui.mjs` + `ui-audit-vm-434/seed-bulk.mjs` — project `shop` gets 420 more tasks
    (every status, labels incl. a 64-char one), 9 milestones (one 180-char title), 320 runs of every mode, 260 inbox
    items, 320 memory entries; a 360-char task title, a 196-char unbroken word, a 300-char repo URL, a 63-char node
    name, a long account name and a project whose name is one 160-char word.
  - `:3102` plain seed (the data of VM-597's `:3101`) for the 1440/1920 pass.
  - `:3103` seed **plus a live node and a real repo**: the node agent process in the VM-266 replay mode (the VM-597
    recipe: `bin.js join` with the CA pin, `bin.js run`, `VIBEM_TESTING=1`, `VIBEM_TEST_FAKE_RUNTIME=` the recorded
    Codex transcript, `DOCKER_HOST`/`VIBEM_DOCKER_SOCK` at a missing socket), a code repo `storefront` and
    `ui-audit-vm-434/make-repo.sh`, which builds a synthetic repo (180 files in one folder, a 20-level deep path with
    a 110-char file name, a 5000-char line, a 4000-line file, a 2.9 MB binary, a font, SVG, symlink, Markdown, two
    PNGs; a `vibem/run-…` branch that changes code, changes one PNG, adds one, deletes and renames files) and lays it
    out exactly as the node's mirror (`<node data>/workspaces/shop/mirrors/storefront.git`, remote branches as
    `refs/remotes/origin/*`, like `WorkspaceManager.syncMirror`). Workbench › Files then reads it through the real
    master → node `files` protocol — no mocks. A Codex API-key account with a dummy vault secret (never sent: replay)
    gives a **running** run on the ready node.
  - `:3105` fresh install with the owner password set: Login and the lock-out.
- Screenshots: `ui-audit-vm-434/gaps.mjs` (scenarios `files`, `filesearch`, `live`, `takeover`, `lockout`, `pwa`,
  `lists`, `liveupdates`, each at light/dark × 1280/390) and the VM-597 tool `ui-audit-2026-12-03/shoot.mjs` for
  every screen at 1440 light, 1440 dark and 1920 light (172 screens each). Chromium headless shell 1255, en-GB, UTC.
- Review: the lead reviewed Files, live node, Take over, lock-out, PWA/push and live updates; two reviewer agents
  (`ui-audit-vm-434/reviewer-brief.md`) took the 1440/1920 pass and the long-lists pass. Every finding was checked
  against the code (`file:line`), the API and the open tasks + the unfiled round-2 bulk file before filing.
- Screenshots live in the run's `/tmp/audit/**` (not in git); the ones that show a finding are attached to its task.

## Gap by gap

| Gap (VM-434) | 1280 / 390 · light / dark | Result |
|---|---|---|
| Run › Live, Take over on a connected node | yes | Live tab of a running run on the replay node: the monitor 502 is VM-617 (known). Take over: the replay run has no provider session, so the session ref was set in the throwaway DB; dialog fine in all variants. |
| Workbench Terminal / Browser streams | partly | The ready node has no Docker (rule: no containers in research runs), so a session cannot start: Terminal shows the raw `connect ENOENT …` error, Browser stays "Starting…" — the round-2 bulk finding `vm597-i26` (actions offered while Docker is unavailable). **Streams themselves not covered**: they need a node with Docker (test machine, VM-534). |
| Containers with running containers | no | Same reason; with Docker down the tab says "0 running" (VM-412, known). Not covered until a run may start containers. |
| Node live metrics | yes | Live meters, load, temp of the replay node render; the stale Health/Self-test tiles are VM-605 (known). |
| Workbench Files: tree, viewer, diff, image compare | yes | Real mirror on the live node. 2 bugs (download hint without Download; diff of images), 3 cosmetics. Live-worktree mode (`run=`) not covered: the replay runtime has no worktree, so the pane says the worktree "is gone" (test-mode artefact, not filed). |
| First-run setup wizard | — | Covered by VM-597 (VM-622, VM-625). |
| Login lock-out | yes | Correct: remaining attempts, the lock message, 429 with the remaining minutes (the window is not extended by attempts while locked, `auth/rate-limit.ts:34`). No finding. |
| PWA install, notification permission | yes (simulated) | Install offered (a synthetic `beforeinstallprompt`), accepted, dismissed, not offered: all consistent. Push: granted-but-no-push-service shows the raw browser error; denied still offers the primary button until clicked — 2 cosmetics (VM-430). Real devices: owner decision 2026-12-03 to assume they work (VM-32). |
| Very long lists | yes | see "Long lists" below |
| Very long free text | yes | see "Long lists" below |
| Live updates over time | yes | Inbox, Runs list and Activity insert new rows at the top: the row under the pointer changes, no fade-in (DESIGN line 69) — 1 bug. There are no toasts in the UI by design (`StartRun.tsx:251` uses an inline note). |
| 1440 px for every screen, 1920 light | 1440 light+dark, 1920 light | see "Wide screens" below |

## Findings

(filled in at the end of the run)

## Not covered

- Terminal and Browser streams, Containers rows and live container metrics of a running run: they need a node that
  may start containers. A research run may not; a test machine (`vibem test-machine create`, VM-534) on a node with
  Docker could run the replay node with a real socket.
- The live worktree of a run (`?run=`) in Workbench Files: the replay runtime keeps no worktree.
- PWA install and web push on real devices (owner decision 2026-12-03, VM-32); headless Chromium has no push service.
- Native tooltips (not rendered headless; titles read from the DOM).

## Sources

- `docs/DESIGN.md` (tree `cff7312e`): line 69 (live data: new items fade in, never reorder under the cursor), line 120
  (`ImageCompare`), lines 313–315 (Workbench · Files).
- `docs/API.md:367` (files API), `docs/research/UI-AUDIT-2026-12.md`, `docs/research/UI-AUDIT-2026-12-03.md` and its
  bulk file, `packages/node/src/files.ts`, `packages/node/src/test-runtime.ts`.
