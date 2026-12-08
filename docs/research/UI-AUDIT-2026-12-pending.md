# UI audit 2026-12 — findings not yet filed (VM-350)

> **Superseded (run 01M8TDH4, 2026-12-02).** These blocks are now a source for `ui-audit-2026-12/build-batch.py`,
> which deduplicated them against run 01M8TB1F's notes and the open tasks. Use the report (`UI-AUDIT-2026-12.md`) for
> where each one went: filed as VM-399..VM-408, added to an open task, or batch item B1..B26.

The run guard `tasks_created` (limit 10 per run) stopped run 01M8TA32 at its 11th `vibem task add` and revoked its
token, so the findings below could not be filed as tasks. Each block is ready to file as one backlog task (type
bug, labels as given, `--backlog`). One screenshot per block is in `docs/research/ui-audit-2026-12/<block id>-*.png`
(attach it with `vibem artifact add <png> --kind screenshot --name <name> --task <KEY>` when filing; the PNGs can then be
deleted from git); the full set was in `/var/tmp/VibeMachine-shots/audit*` of that run (not in git) and can be
re-taken with `scripts/seed-ui.mjs` + the URL given. Note: filing all of them needs a run whose `tasks_created` guard
allows it (each block = 1 task, 27 blocks), or a controller using `vibem task bulk`. Grouping follows VM-350: one task per bug, cosmetics per screen.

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

Screen: `/projects/shop/automations`, 1280 and 390. "health check http://192.0.2.10:8080/healthz answe…" hides the essential "answered 502"; other truncated spans on the page carry a `title`, this one does not (pages/automations/AutomationsPanel.tsx:302).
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

## C1 — A `lost` run looks like a neutral end, not a failure · bug P2 · M5 · ui,runs

Screens: runs list `/projects/<slug>/runs` and run page `/projects/<slug>/runs/<id>`, all viewports and themes (seed runs turn `lost` when the node stays unreachable).
What is wrong: the list's Failed filter includes `lost` (pages/runs/model.ts:13), but a lost run gets a grey pill, no "Why it failed" chevron/expansion (phone: no "Why it failed"), opens on Transcript instead of Log and has no "Diagnose with controller" button; the only explanation is a grey line "node pi5-master unreachable for 10 min; the session is gone".
Cause: ui/kit.tsx ~:53 `statusTone` has no `lost` case (falls back to gray); RunsPage.tsx:213, :298 and RunPage.tsx:44 (default tab), :92 (Diagnose) check `status === 'failed'` only.
Expected: DESIGN.md §2 `--red` = urgent, failed; §1 status colours carry meaning; §5 Run · Log ("default tab of a failed run", runs list expansion) — treat `lost` (and `killed`?) like `failed` everywhere.
Acceptance: unit test of statusTone(lost) = red and of the failed-like predicate; e2e of a lost run in list and page at 1280 and 390.

## C2 — Runs list "Why it failed" hides the reason when the run has no system log · bug P2 · M5 · ui,runs

Screen: `/projects/shop/runs`, failed controller run …n1mkakjt, 1280 and 390. The expansion says "No system log for this run." + "Open the run log" (an empty log); the reason "claude exited 1: API overloaded" appears only in the chevron tooltip. Cause: pages/runs/RunLog.tsx ~:219 (`FailedStep` reads only the log). Expected: show `run.reason` (as the run header does, RunPage.tsx:121) when there is no failed step (DESIGN.md §5 Run · Log: the expansion shows the failed step, its error lines and the hint).
Acceptance: e2e of the failed controller run expansion at 1280 and 390 shows the reason.

## C3 — Opening a live run scrolls its header and Stop/Take over out of view · bug P2 · M5 · ui,runs

Screens: run page Transcript of a running run (e.g. `/projects/shop/runs/<running dev run>`), 1280 and 390. The live transcript follows the end on load and scrolls the page's scroll area, so run id, status pill, Terminal / Take over / Stop and the time bar end up above the fold; the first visible thing is the tab switcher (desktop) or the read-only banner (phone). Ended runs open at the top with "Jump to end". Cause: follow-end scroll in transcript/VirtualList.tsx ~:20-41 picks the shell's scroller.
Expected: DESIGN.md §4 `ProjectTabs` / §5 Run — header and actions stay reachable; follow the end inside the transcript only (or open at the top like ended runs).
Acceptance: e2e opens a running run at 1280 and 390 and asserts the Stop button is in the viewport.

## RunPage — Run page and runs list cosmetics · polish P3 · M5 · ui,runs,polish

- [ ] "No task linked (the agent picked its work)" on chat, controller and test runs (RunPage.tsx:361, :414) — wrong for modes that do not pick work; mode-specific text or hide the Task card.
- [ ] Header Stop dialog has only "Kill now" and "Stop gracefully" plus × (RunStop.tsx:41-60); the Live tab confirmations and Take over have Cancel — add Cancel (DESIGN.md §6 destructive confirmations).
- [ ] Details › Usage numbers (Input 64k, Output 13k, Cache, Cost) in Inter; mono in the header (RunPage.tsx:457-462) — DESIGN.md §6 numbers mono.
- [ ] Runs without a transcript still show a full toolbar of zero chips, "0 msg · 0 tools · 0 in · 0 out · 0 cache" and a dead "Expand all tool calls" chip (transcript/Transcript.tsx:233-251).
- [ ] Side-card task titles truncated without tooltip ("Checkout: apply …") (RunPage.tsx:518).
- [ ] Tab count "Artifacts · 6" vs mono counts without dot elsewhere ("Board 2") (RunPage.tsx:135).
- [ ] Workshop Runs empty state says "…when the scheduler or "Run now" starts one" — workshops have no Run now; their runs come from chat and runbooks (RunsPage.tsx:144).
- [ ] Failed-before-start row: Duration "–", Cost "–" but Tokens "0 / 0" (phone "0 in · 0 out") (RunsPage.tsx:237-239).
Acceptance: e2e run pages (chat, controller, test, dev; running/failed/ended) at 1280 and 390.

## F1 — All keys: nullable switch shows "off" while the effective value is on · bug P2 · M6 · ui,settings,notifications

Screen: Settings › General › Advanced (All keys), Notifications group, e.g. `/settings?setting=notifications.urgent_bypass_quiet`, all viewports/themes. "Approve from webpush / ntfy / telegram" (`notifications.allow_approvals_channels.*`, dangerous) show an off switch; their stored value is `null` = "follow the general setting", and `notifications.allow_approvals` is on — the Notifications page shows the same channels as "Default (on)". The meta `nullLabel` is ignored and once touched there is no way back to null.
Cause: ui/SettingField.tsx ~:1020-1028 (`on={value === true}`).
Expected: nullable switches show the null state ("follow the general setting (on)") and offer Reset to null, like other nullable controls (DESIGN.md §4 `ConfigTable`: effective value, provenance, Reset).
Acceptance: unit test of the switch widget with null; e2e All keys + Notifications at 1280 and 390 agree.

## F2 — Diagnostics shows a stale self-test that contradicts open health items · bug P2 · M8 · ui,diagnostics,health

Screen: `/settings?section=diagnostics`, all viewports. Shows "0 failing · 2 warnings · 15 ok" and "Node connection — pi5-master is ready (ok)" from the 02:45 self-test while the top bar shows "3 health" and an open item "Node connection (pi5-master): failing" from 02:48; Packages › Nodes says unreachable. Related to VM-352 (same stale-self-test root), but this is the Diagnostics display.
Expected: the latest result per check (or a marker that a newer failure exists) with the report time.
Acceptance: e2e with a newer failing health item shows it on Diagnostics at 1280 and 390.

## F3 — Small Settings bugs · bug P3 · M5 · ui,settings

- [ ] Phone settings section strip: the active chip is sometimes scrolled out of view ("Pack…" on dark-p, intermittent; ui/scroll.ts:9-16 runs once before fonts/layout settle) — same pattern as VM-353 (could be fixed together).
- [ ] Tools: "Check for updates" disabled with no reason (ToolsSettings.tsx:109) — add the reason (no ready node).
- [ ] Phone Skills: list is a 300 px inner scroller with no cue (5 of 11 rows visible) (skills/SkillsPanel.tsx:139).
- [ ] MCP edit drawer: disabled Scope/Install selects of built-ins render at full contrast in dark (look editable); the `<aside>` lacks `role="dialog"`/`aria-modal`.
Acceptance: e2e of the four states at 1280 and 390.

## SettingsCosmetics — Global Settings sections cosmetics · polish P3 · M5 · ui,settings,polish

- [ ] All keys: mono keys truncated in a narrow column while half the row is empty (`modes.test.min_minutes_for_new_ta…`; three keys all read `notifications.allow_approvals_cha…`); help "?" wraps alone to its own line; model-policy rules editor cramped (`when` JSON ellipsized, effort select on its own row); custom model picker beside native selects.
- [ ] Automations: two primary buttons ("+ Rule", "+ Schedule"); RuleCard clauses drawn three ways (WHEN filled pill, IF outlined chip, THEN plain text) with grey keywords — DESIGN.md §4 `RuleCard`: bordered chips, keyword in orange micro caps.
- [ ] Skills: two orange buttons ("New skill", "Override globally"); Custom/Overrides empty state is a small dashed card with the right pane gone.
- [ ] Notifications: Telegram "Chat id" input ~23 px higher than "Bot token" in the same row.
- [ ] Diagnostics: raw ISO "valid until 2036-11-29T02:38:59.000Z"; "Account claude-max: ok, logged in on 0 nodes" reads like a problem (doctor/checks.ts:382).
- [ ] Packages: "Agents asking for more: [catalog]" shows a raw enum (packages/PackagesPanel.tsx:102); nixpkgs revision shown twice.
- [ ] Prompt builder: "runtime" marker is a bare 10 px word, DESIGN.md §4 `PromptOption` asks for an "enforced by runtime" grey pill (PromptBuilder.tsx:412-415); merge label "Ask the owner about conflicts" wraps to 3 lines.
- [ ] MCP copy "Servers runs and controllers can use." (mcp/McpSettings.tsx:68) reads as a grammar error.
- [ ] Preview DNS: "now: 172-25-0-3.sslip.io (default)" in sans; hostnames mono (PreviewDnsSettings.tsx:79).
- [ ] General / Limits: "dangerous" pill inline for Network (dev/test) but wrapped under the label for merge/research; Effort native select beside the custom Model combobox; Advanced keys cut ("model_policy.providers.claude.mod…") with ~120 px free (label column fixed 240 px); pill text "owner only" (Security) vs "owner-only" (Git, Registry); "Start runs automatically" hint repeats "now off — the scheduler is off — runs start only manually".
- [ ] Git: providers table — Kind "None (remotes only)" wraps to 3 lines, builtin pills to 2, while the URL column has ~250 px free.
- [ ] Orange text links on General: "manage accounts →" (Account order card), footer "Activity" and "History & undo" (GeneralSettings.tsx:120, 124, 148) — links are `--blue` (DESIGN.md §2); same on Nodes "Open" (see Nodes block).
Acceptance: e2e of each section at 1280 and 390 (light and dark).

## E1 — Node page Settings: "Cordon / Drain above" points at buttons that do not exist; task key in help text · bug P2 · M7 · ui,nodes

Screen: `/nodes/pi5-master`, Settings card › Scheduling and › Maintenance, all viewports/themes. The "Cordon / drain" row says "Cordon / Drain above", but the header offers only "Diagnose with controller" and "Remove node…" (`NODE_ACTIONS_OFFERED` false until VM-5) — the hint names absent controls (packages/web/src/pages/NodeSettingsCard.tsx:255). Maintenance help says "Not applied yet (VM-199)" — a task key in the UI (task 430: no roadmap jargon) (packages/shared/src/schemas/node-settings-meta.ts:507). Check against the node-page redesign VM-362/VM-363 before fixing.
Expected: the hint only when the actions exist (else say how to cordon, e.g. the CLI); help text without task keys.
Acceptance: e2e node-detail at 1280 and 390 asserts no "above" hint without the buttons and no `VM-\d+` in visible text.

## E2 — Usage: two KPI tiles count "ended runs" differently · bug P3 · M8 · ui,usage

Screen: `/usage` (all ranges), all viewports. "Average run … 8 ended runs" next to "44 % succeeded" (= 4 of 9 ended); later "12 ended runs" next to "31 %" (4 of 13). The sub line counts only runs with a duration (`timed`) (UsagePage.tsx:226 vs :231). Expected: the same count in both tiles, or the label "8 timed runs" (DESIGN.md §4 `KPI`: sub line explains the value).
Acceptance: unit test of the KPI model with a run without duration; e2e usage at 1280 and 390.

## E3 — Settings save bar on phones floats ~80 px above the tab bar and hides the edited field · bug P3 · M5 · ui,settings,phone

Screen: `/settings` (any section with an unsaved edit), 390 px, light and dark. The unsaved-changes bar floats ~80 px above the bottom tab bar, page content shows through the gap, and the field just edited ("Effort (dev runs)") is half hidden under it. Cause: ui/ConfigEditor.tsx:200 `max-md:bottom-14` added on top of a scroll area that already ends at the tab bar.
Expected: DESIGN.md §5 Project Settings "sticky Save with change count" — directly above the tab bar, the edited field scrolled into view above it.
Acceptance: e2e at 390 edits a field and asserts the bar touches the tab bar and the field is visible; 1280 unchanged.

## Nodes — Nodes page and Add node dialog cosmetics · polish P3 · M7 · ui,nodes,polish

- [ ] "Open" link on "Machines being added" rows is orange (pages/provisions/ProvisionPages.tsx:245); links are `--blue`.
- [ ] At 1920 px the "Machines being added" rows put ~550 px between the name and the pills/actions.
- [ ] Add node dialog: "Before you start" bullets are "☐" glyphs that look like checkboxes but cannot be ticked; the dialog jumps when switching Autonomous ↔ Manual (title y 211 → 263 at 1280); "Details: docs/INSTALL-NODE.md" path in Inter (mono per DESIGN.md §6) (provisions/AddNodeDialog.tsx:179).
Acceptance: e2e nodes + Add node dialog at 1280, 390 and 1920.

## Jobs — Jobs screen cosmetics · polish P3 · M8 · ui,jobs,polish

- [ ] Light theme: the job drawer Log panel is a light box (`bg-bg`, tx2) without the orange latest-line cursor — DESIGN.md §2 terminal surface ("terminals and log viewers stay dark in both themes") and §4 `LogViewer` (JobsPage.tsx:337); the red error line of a failed job is indented 16 px relative to the drawer.
- [ ] Column headers uppercase (JOB, SCOPE, STATUS…) while Nodes, Accounts, Usage, About tables use sentence case.
- [ ] 1280: Progress text cut ("installing playwri…") while Attempts has spare room.
- [ ] Phone cards have no Logs / Cancel / Retry and no time — DESIGN.md §5 Jobs phone (`JobsPhone`): running card expanded with Logs/Cancel, failed card with Logs/Retry.
Acceptance: e2e jobs + drawer at 1280 and 390, light and dark.

## UsageAccounts — Usage and Accounts cosmetics · polish P3 · M8 · ui,usage,accounts,polish

- [ ] Usage "Most expensive runs": duration/tokens/cost/status not in fixed columns — "$1.80", "$1.28", "$0.12" at different x depending on the status pill (UsagePage.tsx:529-534); at 1920 the run label and its numbers are ~750 px apart; Breakdown table ~800 px gap between name and Runs.
- [ ] Usage 24 h chart: start and end labels both "02:00" with no day.
- [ ] Usage: task keys ("SHO-1") and Breakdown › Models names in Inter while model names in "Most expensive runs" are mono (DESIGN.md §6 ids mono).
- [ ] Accounts 1280: secret name cut "CLAUDE_SETUP_TOK…" while Projects has room; in "Logins per node" the secret name is Inter instead of mono.
- [ ] Shop Board at 1920: the tab-bar divider runs 24 px past the content edge on both sides.
Acceptance: e2e usage and accounts at 1280, 390 and 1920.
