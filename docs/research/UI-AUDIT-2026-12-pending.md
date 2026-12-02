# UI audit 2026-12 — findings not yet filed (VM-350)

The run guard `tasks_created` (limit 10 per run) stopped run 01M8TA32 at its 11th `vibem task add` and revoked its
token, so the findings below could not be filed as tasks. Each block is ready to file as one backlog task (type
bug, labels as given); screenshots were in `/var/tmp/VibeMachine-shots/audit*` of that run (not in git) and must be
re-taken with `scripts/seed-ui.mjs` + the URL given. Grouping follows VM-350: one task per bug, cosmetics per screen.

## G1 — Workbench with no node: enabled 'Open terminal'/'Open browser', Files says 'again' and 'pick a file in the tree' with no tree · P2 · M5 · ui,workbench

Screens: Project › Workbench — Terminal `/projects/<slug>/workbench/terminal`, Browser `…/workbench/browser`, Files `…/workbench`; fresh instance with no node; 1280 and 390, light and dark.

What is wrong:
- Terminal: "No terminal open" with an enabled orange **Open terminal**; Browser: "No browser open" with an enabled **Open browser** — neither says there is no node, so the click can only fail (TerminalPane.tsx ~:376, BrowserPane.tsx:98 only `disabled={open.isPending}`).
- Files on the same page says "No node is connected… show **again** once a node is online" (no node ever existed), "No file open — Pick a file in the tree…" although there is no tree, and "Diff vs main" is enabled (FilesPane.tsx ~:114).

Expected: DESIGN.md §6 "Empty states say what will appear and offer the one next action": one consistent no-node state on the three sub-tabs with **Add node** as the action; Open buttons disabled with the reason (as the Codex add-account dialog does: "No ready node — start or join one first").

Acceptance: with no ready node the three sub-tabs show the same no-node state, Open terminal/Open browser/Diff are disabled with the reason; e2e against an empty master at 1280 and 390.

Screenshots: re-take at the URLs above (empty instance: a fresh master with one blank project).

## G2 — Add account: recommended Claude login has an enabled Start with no ready node (Codex path is guarded) · P2 · M5 · ui,accounts

Screen: Accounts `/accounts` → "+ Account" dialog, fresh instance with no node, 1280 and 390.

What is wrong: the option "Claude subscription — Log in here (**recommended**)" explains "A node runs claude setup-token" and shows an enabled orange **Start** without any warning, while the Codex option of the same dialog shows red "No ready node — start or join one first." and disables "Add and log in". Start also stands alone in the body while Back sits in the footer.
Cause: pages/AccountAddLogin.tsx ~:140 has no node guard; compare pages/AccountAdd.tsx ~:305.

Expected: the same no-node guard on every node-based login (disabled + reason + link to Add node); without a ready node recommend the paths that work (setup token / API key). Dialog actions bottom-right (DESIGN.md §4 `Dialog`: primary action bottom-right).

Acceptance: with no ready node, Start is disabled with the reason; with a ready node unchanged; e2e (route-mocked nodes list) at 1280 and 390.

Screenshots: re-take at the URLs above (empty instance: a fresh master with one blank project).

## G3 — Chats: unknown chat id renders a live chat with a working composer · P2 · M5 · ui,chats

Screen: Project › Chats with an unknown chat id `/projects/shop/chats/01XXXXXXXXXXXXXXXXXXXXXXXX` (stale link, deleted chat), 1280 and 390, light and dark.

What is wrong: the page renders a live chat: header "chat · Your first message starts the session.", body "This chat could not be found.", and below it a working **Message composer** — sending would post to a chat that does not exist.
Cause: pages/chats/ChatsPage.tsx ~:193 passes the not-found text as the chat `intro` and keeps the composer.

Expected: a not-found state like "Run not found" / "Project not found": title, one line, link back to Chats, no composer, no status bar (DESIGN.md §6 empty states).

Acceptance: unknown chat id shows the not-found card without composer; e2e at 1280 and 390.

Screenshots: re-take at the URLs above (empty instance: a fresh master with one blank project).

## G4 — Dashboard on a fresh instance: empty Nodes/Accounts cards offer no action; Live runs text contradicts 'Scheduler is off' · P2 · M5 · ui,dashboard

Screen: Dashboard `/` on a fresh instance (no node, no account, no runs), 1280 and 390, light and dark.

What is wrong:
- "Nodes" card: "No node has joined yet." and "Accounts · 5 h window": "No provider account yet." — no Add node / Add account action, only the small "all" header link (DashboardPage.tsx ~:504, ~:592).
- "Live runs": "The scheduler starts runs when projects have ready tasks." directly under the "Scheduler is off" banner, with no node and no account either — the sentence is false for this instance (DashboardPage.tsx ~:286).

Expected: DESIGN.md §6 "Empty states say what will appear and offer the one next action" — Add node and Add account buttons in the empty cards; the Live runs empty text names the first real blocker (no node / no account / scheduler off / no ready tasks).

Acceptance: on an empty master the three cards show the right next action; e2e at 1280 and 390.

Screenshots: re-take at the URLs above (empty instance: a fresh master with one blank project).

## G5 — Not-found states inconsistent (node, task, run, settings section) · P3 · M5 · ui,web

Screens: not-found states, 1280 and 390, light and dark (UI audit VM-350):
- Unknown node `/nodes/nope`: bare red "Node not found." — no card, no link back (NodesPage.tsx ~:508).
- Unknown task `/projects/shop/board?task=SHO-999`: drawer with red "Task not found." (board/TaskDrawer.tsx ~:130).
- Unknown run `/projects/shop/runs/<bad id>`: card titled "Run not found" whose body repeats "Run not found." (runs/RunPage.tsx ~:54: title + errorMessage).
- Unknown settings section `/settings?section=nope`: silently shows General while the URL keeps `nope`.
- Good examples: unknown project and unknown route (card + link back).

Expected: a 404 is an empty state (DESIGN.md §6: say what is there and offer the next action) — "<Thing> not found" card, one explanatory line, link back; red error text only for real failures. Unknown settings section: replace the URL with the resolved section.

Acceptance: the four cases use the shared not-found card; e2e at 1280 and 390.

Screenshots: re-take at the URLs above (empty instance: a fresh master with one blank project).

## G6 — Global controller logs a 404 console error before its first session · P3 · M5 · ui,controller

Screen: Global controller `/controller` before its first session (fresh instance), every viewport/theme.

What is wrong: every visit logs a console error `404 /api/v1/controller`. Cause: pages/Pages.tsx ~:37 — `load` calls `getGlobalController` directly. Task 526 removed the same 404 for the project controller by checking the run list first (ProjectPage.tsx, ProjectControllerChat).

Expected: no console error on a healthy page; same pre-check as the project controller.
Acceptance: e2e on an empty master at 1280 and 390 asserts no console errors on /controller.

Screenshots: re-take at the URLs above (empty instance: a fresh master with one blank project).

## G7 — First self-test of a fresh install labelled '(upgrade)'; '1 warnings'; outbox lag '— 0 events behind' · P3 · M8 · ui,diagnostics

Screens: Activity `/activity`, Dashboard recent activity, Settings › Diagnostics `/settings?section=diagnostics` on a fresh install.

What is wrong:
- The first self-test of a new instance is labelled an upgrade: "self-test (upgrade): 0 failing, 1 warnings, 10 ok" and Diagnostics "Last self-test just now (after an upgrade, version 0.4.0)" — nothing was upgraded. Cause: packages/master/src/doctor/service.ts ~:170 (no previous report → `'upgrade'`).
- "1 warnings" — no singular (doctor/service.ts ~:121).
- Diagnostics "Event outbox lag — largest lag: — 0 events behind" (doctor/checks.ts ~:414): dash plus zero.

Expected: trigger `first` (or `start`) for the first run, shown as "self-test (first start)"; correct plurals; "no lag" when 0.
Acceptance: unit tests for the trigger and texts; e2e diagnostics/activity on an empty master at 1280 and 390.

Screenshots: re-take at the URLs above (empty instance: a fresh master with one blank project).

## G11 — Project header on an empty project blames the scheduler and offers Run now · P3 · M5 · ui,projects

Screen: project header on every tab of an empty project (`/projects/<slug>/…`, no tasks, no node, no account), 1280 and 390.

What is wrong: the header says "Waiting: the scheduler is off — runs start only manually" next to a primary **Run now**; the project has no tasks, no node and no account, so Run now cannot start anything, and its menu offers Auto / Dev / Test / Merge without a hint.

Expected: the reason names the first real blocker (no ready tasks → "+ Task"; no node → Add node; no account → Add account) and Run now is disabled with that reason when nothing can start (DESIGN.md §6: say what will appear and offer the one next action).
Acceptance: empty project shows the real blocker; seeded project unchanged; e2e at 1280 and 390.

Screenshots: re-take at the URLs above (empty instance: a fresh master with one blank project).

## G-empty-polish — Empty-state polish: Chats box flush on card edge, Containers repeats its title, Search 'Files' chip without count · P3 · M5 · ui,polish

Empty-state polish found on a fresh instance (UI audit VM-350), 1280 and 390, light and dark:

- [ ] **Chats** `/projects/<slug>/chats` with no chat: the dashed "Pick a chat or start a new one" box sits inside the Card with ~40 px above and 0 px below, its bottom dashes touching the card border (double frame). Cause: pages/chats/ChatsPage.tsx ~:141 (`EmptyState` with `mt-10` inside `<Card>`). Expected: centred with equal padding, or no card around it.
- [ ] **Containers** `/projects/<slug>/containers`: title "No containers, images or volumes", body repeats "No containers, images or volumes of this project on any node right now." With no node it should say a node is needed (Add node) and what creates containers (runs, environments) — DESIGN.md §6.
- [ ] **Search** `/search?q=foo`: every type chip shows a count (Tasks 0, Inbox 0, Memory 0, Transcripts 0) except "Files" — show "–" (files search runs on demand) to keep the row consistent.

Acceptance: e2e of the three screens on an empty master at 1280 and 390.

Screenshots: re-take at the URLs above (empty instance: a fresh master with one blank project).

## B1 — Composer hint says "Enter sends" on phones, where Enter inserts a new line · bug P2 · M5 · ui,controller,phone

Screens: every composer (project/global Controller, Chats, steer, takeover) at 390 px touch, light and dark; e.g. `/projects/sync-music/controller`.
What is wrong: the hint under the box reads "Enter sends · Shift+Enter or Ctrl+Enter for a new line", but on a touch-only device `composerKey()` lets Enter insert a newline (reproduced: 390 px, coarse pointer, Enter → textarea value "hello\n", nothing sent). Cause: packages/web/src/ui/composer.ts:39-42 (`sendHint` ignores `touchOnly()`), :56.
Expected: DESIGN.md §4 `Composer` — the hint states the real send keys; on touch: "Send button sends · Enter adds a line".
Acceptance: unit test of `sendHint` for touch/fine pointers; e2e at 390 (touch) and 1280 checks the hint text.

## B2 — Kanban card of a task with a running run shows no run · bug P2 · M5 · ui,board

Screen: Board Kanban `/projects/sync-music/board`, 1280 and 390. SM-1 had run …B3667F running (Lanes view: "live" with accent border, lane card "dev · running 34 min"), but its Kanban card shows only key, P1, LANE A and the source tag — no run, node or live marker.
Cause: packages/web/src/pages/board/BoardPage.tsx:1013-1030 (meta line has milestone/mode/type/deps/files/attempts/labels, no run).
Expected: DESIGN.md §4 `TaskCard` — "meta line (run, node, attempts)", consistent with the Lanes view.
Acceptance: a card whose task has a live run shows run mode + node + a live marker; e2e lanes-board at 1280 and 390.

## D1 — Project Settings › MCP (phone): the 'chat' column of the MCP × mode matrix is off-screen · bug P2 · M5 · ui,settings,mcp,phone

Screen: `/projects/shop/settings?section=mcp`, 390 px, light and dark. The scroller is 364 px wide, its content 408 px; the chat header starts at x=371, so only dev/test/merge/ctrl are visible and nothing hints a fifth column — the chat switches are effectively invisible.
Cause: packages/web/src/pages/mcp/ProjectMcp.tsx:61 (`overflow-x-auto`, `max-md:w-14` per column).
Expected: DESIGN.md §6 "tables scroll inside their own box" with a visible cue, or all five columns fit (narrower columns / stacked per-mode rows on phones).
Acceptance: e2e at 390 asserts every mode column header is within the viewport or a scroll cue is shown; 1280 unchanged.

## D2 — Automations execution log: failure reason truncated with no tooltip · bug P3 · M5 · ui,automations

Screen: `/projects/shop/automations`, 1280 and 390. "health check http://10.0.1.140:8080/healthz answe…" hides the essential "answered 502"; other truncated spans on the page carry a `title`, this one does not (pages/automations/AutomationsPanel.tsx:302).
Expected: full reason reachable (title + wrap on phones / expandable row).
Acceptance: e2e checks the reason is fully visible or in a title at 1280 and 390.

## Header — Project header cosmetics (every project tab) · polish P3 · M5 · ui,projects,polish

- [ ] Scheduler line "Running: dev run running" (label + reason repeat the word); when idle "Waiting: the scheduler is off — runs start only manually" sits right under the global "Scheduler is off — runs start only manually" banner (same message twice). Cause: packages/web/src/ui/scheduler.tsx:82 + the master's reason text. Expected: one statement ("Running: dev run"), no repeat of the banner.
- [ ] Long names (`/projects/kvartyrna-bukhhalteriia/*`, 1280): when the H1 wraps to two lines the rename/pin icons sit ~130–140 px right of the text end next to Pause. Cause: pages/ProjectPage.tsx:304-308 (wrapped h1 takes the full flex width). Expected: icons follow the name as for "Shop".
- [ ] Workshop (`/projects/tcl-tv-cleanup`): green "active" pill next to grey "dormant" pill reads as a contradiction (ProjectPage.tsx:311-314). Expected: one state pill.
Acceptance: e2e of Shop, the long-name project and the workshop at 1280 and 390.

## Automations — Automations tab cosmetics · polish P3 · M5 · ui,automations,polish

- [ ] Four orange primary buttons in one view ("+ Rule", "+ Schedule", "Deploy", disabled "Request deploy") while "+ Environment" is secondary (AutomationsPanel.tsx:80, SchedulesSection.tsx:139 vs EnvironmentsSection.tsx:130). DESIGN.md §4 `Button`: one primary per view; the add actions share one style.
- [ ] Dialog inputs differ: New rule / schedule / environment use filled `bg-bg` 40 px inputs, Add a repository `bg-s1` 36 px (INPUT constants in AutomationsPanel.tsx:357, SchedulesSection.tsx:285, EnvironmentsSection.tsx:393, also workshop/RunbooksPage.tsx:38, NewWorkshop.tsx:65). DESIGN.md §2: inputs on `--s1`, control height 32; one shared input class.
- [ ] Phone: rule/schedule names truncated ("Redeploy dev after a s…", "Щомісячне зняття …") because switch + "on" + 2–3 44 px buttons share the title row (AutomationsPanel.tsx:175). Expected: actions on their own row on phones.
- [ ] Environments empty state: inline code `docker compose up -d --build` breaks across lines ("up" / "-d --build"); keep commands unbroken.
Acceptance: e2e project-automations at 1280 and 390 (light and dark).

## ProjectSettings — Project Settings cosmetics · polish P3 · M5 · ui,settings,polish

- [ ] Danger zone (phone): the "Turn off after" hint is squeezed into a ~100 px column beside the select, 9 lines tall (ui/DangerSwitches.tsx:131 `flex-1 min-w-0` without a basis). Expected: hint wraps below the select at full width.
- [ ] The "dangerous" pill wraps to its own line under "Network (merge runs)" / "Network (research runs)" but sits inline for dev/test → uneven rows (ui/SettingField.tsx:1398-1401).
- [ ] Phone: the settings search placeholder embeds the full project name and is cut mid-word without ellipsis ("Search settings of Квартирна бухгалтерія — об") (ui/SettingsSearch.tsx:32). Expected: short placeholder ("Search settings").
- [ ] Full machine access card: the "Settings" link is orange (pages/settings/FullAccessCard.tsx:90 `text-ac`); links are `--blue` (DESIGN.md §2).
- [ ] Delete project dialog copy: "9 memory" → "9 memory entries".
Acceptance: e2e project-settings sections at 1280 and 390.

## Memory — Memory cosmetics · polish P3 · M5 · ui,memory,polish

- [ ] Kind tag "decision" is orange-tinted (pages/memory/MemoryPage.tsx:58 `decision: 'ac'`); DESIGN.md §1 reserves orange for the primary action, active tab and owner counters.
- [ ] Phone: the kind chip row scrolls sideways, "Notes" sits entirely off-screen with no overflow cue while "Superseded" wraps to the next line. Expected: chips wrap (or a scroll fade).
Acceptance: e2e project-memory at 1280 and 390.

## Board — Board toolbar, List and drawer cosmetics · polish P3 · M5 · ui,board,polish

- [ ] Phone (projects with three views — Kanban/Lanes/List): "+ Task" wraps alone onto its own row above the search (BoardPage.tsx:364-406); Shop keeps it on row 1. Expected: stable toolbar.
- [ ] The "All labels" select is shown with no other option (no task has labels) (BoardPage.tsx:436); List view header "MS" is an unexplained abbreviation and shows "—" in every row (BoardPage.tsx:1152). Expected: hide/disable empty filters; header "Milestone".
- [ ] Task drawer at 390: every field stacks label over value, 11 fields take ~520 px before the description (TaskDrawer.tsx:192-245); the drawer never shows the task's lane although card and list show "LANE B". Expected: compact two-column grid; lane as a field (DESIGN.md §4 `TaskDrawer` fields grid).
Acceptance: e2e board views and drawer at 1280 and 390.

## ChatsDialog — New chat dialog mixes two field styles · polish P3 · M5 · ui,chats,polish

`/projects/shop/chats` → New chat, 1280 and 390: "Model" is a custom combobox (s2 fill, mono, small chevron), "Effort" and "Node" are native selects (s1, sans, native chevron) (pages/chats/ChatsPage.tsx:266-288). Expected: one control style per dialog (DESIGN.md §2 inputs on s1). Acceptance: e2e new-chat dialog at 1280 and 390.

## Runbooks — Runbook cards · polish P3 · M5 · ui,workshop,polish

`/projects/tcl-tv-cleanup/runbooks`, 1280: "Firmware check" is stretched to the height of "Re-apply debloat" (~100 px empty) and offers "When scheduled: ask first | auto" although it runs "on demand only" (workshop/RunbooksPage.tsx:79 grid, :214-224). Expected: cards size to content (`items-start`); policy switch only with a schedule (DESIGN.md §4 `RunbookCard`). Acceptance: e2e workshop-runbooks at 1280 and 390.

## ControllerCosmetics — Controller transcript cosmetics · polish P3 · M5 · ui,controller,polish

- [ ] "turn finished 02:44" uses HH:mm while message lines use HH:mm:ss (transcript/Transcript.tsx:619 `clock()`); DESIGN.md §4 `TranscriptMessage`: HH:mm:ss.
- [ ] Phone, empty controller intro: the command `vibem controller say "…" -p sync-music` breaks inside the flag ("-" / "p sync-music") (ProjectPage.tsx:686); the status bar cuts the short scope to "controller:sync-mu…" for "Your first message starts the ses…".
- [ ] Usage line separators — filed as VM-385.
Acceptance: e2e controller screens at 1280 and 390.
