# UI audit follow-up: the states VM-350 could not cover (VM-434)

Status: done (runs 01M8YZTT and 01M8Z21C, 2026-12-03). Findings filed as backlog tasks in M5; keys in the table below
and in `ui-audit-vm-434/filed.json`.

## Question

VM-350 (`docs/research/UI-AUDIT-2026-12.md`, section "Not covered") could not audit states that need a connected node,
a checked-out repo, a fresh install, very long data, time, or other widths. Task VM-434 asks to check each of them at
1280 and 390 px in light and dark (or say why not) and to file the findings as tasks with screenshots, without
duplicates. Round 2 (VM-597, `docs/research/UI-AUDIT-2026-12-03.md`) already covered part of this list; this pass
takes the rest and says, per gap, who covered it.

## Method

- Trees `cff7312e` (run 01M8YZTT, stopped by a usage limit) and `0d4ae203` (run 01M8Z21C, which re-shot every finding
  and the two review passes after the first run's `/tmp` was lost; between the two trees the web UI changed only on
  the node page and Diagnostics, VM-605), `pnpm install --frozen-lockfile && pnpm build`.
- Throwaway masters from this build on test ports (`docs/research/ui-audit-vm-434/start-master.sh`; role master,
  scheduler off, owner password set with `reset-password`). No Docker container was started (research run rule).
  - `:3101` **bulk**: `scripts/seed-ui.mjs` + `ui-audit-vm-434/seed-bulk.mjs` — project `shop` gets 420 more tasks
    (every status, labels incl. a 64-char one), 9 milestones (one 180-char title), 320 runs of every mode, 260 inbox
    items, 320 memory entries; a 360-char task title, a 196-char unbroken word, a 300-char repo URL, a 63-char node
    name, a long account name and a project whose name is one 160-char word.
  - `:3102` plain seed (the data of VM-597's `:3101`) for the 1440/1920 pass.
  - `:3103` seed **plus a live node and a real repo** (`ui-audit-vm-434/live-node.sh <port> <node home>` does all of
    this): the node agent process in the VM-266 replay mode (the VM-597 recipe: `bin.js join` with the CA pin, `bin.js run`, `VIBEM_TESTING=1`, `VIBEM_TEST_FAKE_RUNTIME=` the recorded
    Codex transcript, `DOCKER_HOST`/`VIBEM_DOCKER_SOCK` at a missing socket), a code repo `storefront` and
    `ui-audit-vm-434/make-repo.sh`, which builds a synthetic repo (180 files in one folder, a 20-level deep path with
    a 110-char file name, a 5000-char line, a 4000-line file, a 2.9 MB binary, a font, SVG, symlink, Markdown, two
    PNGs; a `vibem/run-…` branch that changes code, changes one PNG, adds one, deletes and renames files) and lays it
    out exactly as the node's mirror (`<node data>/workspaces/shop/mirrors/storefront.git`, remote branches as
    `refs/remotes/origin/*`, like `WorkspaceManager.syncMirror`). Workbench › Files then reads it through the real
    master → node `files` protocol — no mocks. A Codex API-key account with a dummy vault secret (never sent: replay)
    gives a **running** run on the ready node (the project's `modes.dev.provider` set to codex, else the seeded Claude
    account is picked and the run fails on its missing vault secret).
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
| Workbench Files: tree, viewer, diff, image compare | yes | Real mirror on the live node. 3 bugs (VM-692 download hint without Download, VM-693 diff of images, VM-694 default repo), 1 cosmetic (VM-425). Tree with 180 files, 20-level path, 5000-char line, 4000-line file and `line=` jump, SVG, symlink, Markdown preview, image compare, name filter and content search: fine. Live-worktree mode (`run=`) not covered: the replay runtime has no worktree, so the pane says the worktree "is gone" (test-mode artefact, not filed). |
| First-run setup wizard | — | Covered by VM-597 (VM-622, VM-625). |
| Login lock-out | yes | Correct: remaining attempts, the lock message, 429 with the remaining minutes (the window is not extended by attempts while locked, `auth/rate-limit.ts:34`). No finding. |
| PWA install, notification permission | yes (simulated) | Install offered (a synthetic `beforeinstallprompt`), accepted, dismissed, not offered: all consistent. Push: granted-but-no-push-service shows the raw browser error; denied still offers the primary button until clicked — added to VM-430. Real devices: owner decision 2026-12-03 to assume they work (VM-32). |
| Very long lists | yes | 5 bugs: lists that load one capped page and treat it as everything (VM-690, VM-695–VM-699); see "Long lists" below |
| Very long free text | yes | 2 cosmetics (repo name VM-425, phone node heading VM-431); task drawer, 180-char milestone, unbroken project name, long node name at 1280, inbox/memory detail: fine |
| Live updates over time | yes | Inbox, Runs list and Activity insert new rows at the top: the row under the pointer changes, no fade-in (DESIGN line 69) — VM-691. There are no toasts in the UI by design (`StartRun.tsx:251` uses an inline note). |
| 1440 px for every screen, 1920 light | 1440 light+dark, 1920 light (172 screens each) | 1 cosmetic (Dashboard Recent activity, VM-383), more evidence for VM-386; see "Wide screens" below |

## Findings

Filed as backlog tasks in M5 (10, the research run's task guard) with screenshots; cosmetics went to the open
cosmetics task of their screen. Source data: `ui-audit-vm-434/findings-{lead,lists,wide}.json`, filed by
`ui-audit-vm-434/file.py` (state in `filed.json`).

| Task | P | Kind | Finding | Cause |
|---|---|---|---|---|
| VM-690 | 2 | bug | Inbox lists at most 200 items per status, no paging: "200 open" while 271 are open; Dashboard "Needs you 200 · 51 urgent" (69 urgent open) | `InboxPage.tsx:300-313`, `Shell.tsx:57-63`, `DashboardPage.tsx:86,132` |
| VM-694 | 2 | bug | Workbench › Files from the tab: "The project has no repos" next to a select showing the code repo | `FilesPane.tsx:60-65` vs `master/src/api/files.ts:96-99` |
| VM-695 | 2 | bug | Dashboard "Runs 0 · Nothing running" and Nodes "0 running" while 3 runs are active (newest 50 runs only) | `ui/slots.ts:69` |
| VM-696 | 2 | bug | Projects "Last run: no runs yet" for projects with runs (newest 200 runs of all projects) | `ProjectsPage.tsx:65,73-74` |
| VM-697 | 2 | bug | Memory `?entry=` link to an entry older than the newest 200 opens "Entry not found" (Search and controller summaries link there) | `memory/MemoryPage.tsx:243-252` |
| VM-698 | 2 | bug | History & undo: task picker has only the first 200 tasks; a link to SHO-300 silently shows SHO-1 with its Revert | `HistoryPage.tsx:131,152` |
| VM-699 | 2 | bug | Search type chips count only the merged top 50: "Tasks 0 · Inbox 0 · Memory 50" for a query with hundreds of task hits; no way past 50 | `SearchPage.tsx:342,454` |
| VM-691 | 3 | bug | Live updates push Inbox / Runs / Activity rows down under the pointer, no fade-in (DESIGN line 69) | `InboxPage.tsx:313`; no fade-in keyframes in `styles.css` |
| VM-692 | 3 | bug | Files: too-large and binary files say "download it" but have no Download button | `workbench/FileViewer.tsx:134`; hints `node/src/files.ts:297,314` |
| VM-693 | 3 | bug | Files diff: images "No line changes recorded", an added PNG labelled M, no ImageCompare | `transcript/diff.ts:171-205`, `Transcript.tsx:1205` |
| VM-425 | 3 | cosmetic (added) | Files viewer header truncates the path at the end (file name hidden); Repos card cuts a long repo name to "v.." on phones, no title | `FileViewer.tsx:183`, `repos/ReposPage.tsx:262` |
| VM-431 | 3 | cosmetic (added) | Phone node page h1 cuts a long node name, no title | `NodesPage.tsx:1087` |
| VM-430 | 3 | cosmetic (added) | Web push: "Enable on this device" stays primary when permission is denied; raw "Registration failed - permission denied." | `settings/NotificationsSettings.tsx:89-92,160-164,170` |
| VM-383 | 3 | cosmetic (added) | Dashboard Recent activity at 1440/1920: one-line table layout leaves ~215 px for the text (4–5 line rows, ids broken) | `ActivityPage.tsx:243-277`, `DashboardPage.tsx:205` |
| VM-386 | 3 | evidence | Content caps still differ at 1920: Activity 1100 px, Search 960 px, others 1240 px (VM-386 still says Activity is full width) | `ActivityPage.tsx:395`, `SearchPage.tsx:309` |

### Long lists

Six of the bugs above (VM-690, VM-695–VM-699) share one cause: a page fetches **one capped page** (`limit: 50` or `200`, or the merged
top 50 of Search) and treats it as the whole set — counts, "nothing running", "no runs yet", "not found" and pickers
are then wrong as soon as the data outgrows the page. Board (Kanban, List, Lanes), Runs, Memory, Activity and
Milestones page correctly ("Load more" / "Load older"), and their counts agree with the API. When fixing them, a
review rule helps keep the family closed: a list query that ignores `next_cursor` must not feed a count, a "none"
state or an existence check.

### Wide screens

1440 light/dark and 1920 light of 172 screens (shop, music, the Cyrillic project, the workshop, global, settings,
nodes, runs): most layouts at 1920 are the 1440 layout capped at 1240 px (VM-386). No horizontal overflow, no new
console errors, no dark-mode contrast problem that is not filed. The only layout that gets *worse* on wider screens is
the activity feed inside the Dashboard card (container query switches to the table layout at 768 px, VM-383).

## Recommendation

Fix the capped-page family first (VM-690, VM-695–VM-699, P2): they make counts and "nothing here" states wrong on any
installation that has been running for a few weeks. Each needs either a count/aggregate from the master or paging
through `next_cursor`; the Dashboard and Nodes run counts should use a status filter instead of the newest 50. Then
VM-694 (Files unusable for projects without a workspace repo) and the Files viewer pair VM-692/VM-693.

## Phased plan

1. VM-695 + VM-690 (Dashboard and Inbox counts): status-filtered queries / server counts.
2. VM-696, VM-697, VM-698, VM-699: per-project last run, fetch-by-id, searchable pickers, per-type search counts.
3. VM-694, VM-692, VM-693: Workbench Files default repo, raw download, binary/image diff.
4. VM-691: hold live inserts under the pointer + fade-in (shared list helper).
5. Cosmetics through their screen tasks (VM-383, VM-425, VM-430, VM-431, VM-386).

## Open questions

None for the owner: every finding has a clear expected behaviour in DESIGN.md or in the rest of the UI.

## Not covered

- Terminal and Browser streams, Containers rows and live container metrics of a running run: they need a node that
  may start containers. A research run may not; a test machine (`vibem test-machine create`, VM-534) on a node with
  Docker could run the replay node with a real socket.
- The live worktree of a run (`?run=`) in Workbench Files: the replay runtime keeps no worktree.
- PWA install and web push on real devices (owner decision 2026-12-03, VM-32); headless Chromium has no push service.
- Native tooltips (not rendered headless; titles read from the DOM).
- Long lists in dark at 390 px were sampled by the lead (task drawer, node, unbroken project, Repos, Milestones,
  Accounts), not read screen by screen; the list bugs above are data bugs, independent of theme and width.

## Sources

- `docs/DESIGN.md` (trees `cff7312e`, `0d4ae203`): line 69 (live data: new items fade in, never reorder under the cursor), line 120
  (`ImageCompare`), lines 313–315 (Workbench · Files).
- `docs/API.md:367` (files API), `docs/research/UI-AUDIT-2026-12.md`, `docs/research/UI-AUDIT-2026-12-03.md` and its
  bulk file, `packages/node/src/files.ts`, `packages/node/src/test-runtime.ts`.
