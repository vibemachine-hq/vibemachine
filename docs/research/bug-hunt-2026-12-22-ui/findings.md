# Web UI bug hunt, 22 December 2026 · VM-2223

<!-- BEGIN summary -->
**29 bug tasks filed** in the backlog of M33 (labels `ui`, `bug-hunt`) for 30 confirmed findings: 0 P1, 7 P2, 22 P3. 32 unconfirmed suspicions are listed apart and not filed.
<!-- END summary -->

**This hunt is not finished.** Its first run (`01MAFDTB`, build `28f1b59ed`) stopped early on its context limit. The
section "Not covered yet" says what a next run has to do. Every task is in the backlog: the owner reviews the list
before any of them becomes ready (decision of 2026-12-22). This report contains no product changes.

## Method

- **Build and masters.** `pnpm build`, then throwaway masters from this tree on test ports 3101 to 3110
  (`start-master.sh`): the e2e seed and a fresh install for the setup wizard. The scheduler is off.
- **Sweep.** `sweep.mjs` opened every screen of `pages.mjs` in one interface mode at 1280 and 390 px, light and dark.
  It recorded layout problems, console and network errors, nested click targets, small touch targets, weak contrast and
  controls without a name.
- **Live runs.** `live-node.sh` joined a replay node. `live.mjs` watched up to seven pages through a real run and
  compared each with its reloaded version.
- **Keyboard.** A Tab walk over 22 screens at 1280 px.
- **Areas.** Five helpers each worked on their own master: simple mode, connections and nodes, entity links and errors,
  settings, daily work flows. The lead did the sweep, the live runs, the controller chats and the keyboard walk.
- **Each finding** has its steps, its cause in the code (file and line) and screenshots in its task. Findings of the
  earlier rounds (VM-1222, VM-1722, VM-1959, VM-1994) and of the core hunt VM-2222 were excluded with
  `vibem task similar --all`.

## Tooling (reusable)

- `start-master.sh <port> <dir> seed|bulk|noseed`, `live-node.sh <port> <node-home>`, `observe.mjs`: as in VM-1994.
- `sweep.mjs <port> <simple|expert> [--only <regex>] [--views …] [--themes …]`: about 1 minute per width and theme.
- `live.mjs <port> <desktop|phone> <simple|expert> <tag> <mode> name=path…`: about 90 s, most of it the run.
- `sheet.mjs`: contact sheets of screenshots.
- `lib.mjs launch()` shares four browser slots between all scripts. The run container has 7.4 GB: without the slots,
  masters were killed by the memory limit three times. Start masters with `NODE_OPTIONS=--max-old-space-size=700`.
- `file.py [--dry] [ID…]` uploads the screenshots and files the bugs, all with `--backlog`. `report.py --write` fills
  the tables below.
- Screenshots and data go to the git-ignored `.playwright-mcp/hunt/`. The ids below are artifacts of VM-2223.

## Checked and fine

- Live updates: every watched page equalled its reloaded version after a run, in expert mode at 1280 px and in simple
  mode at 390 px. The fixes of VM-2048 to VM-2050 hold, also after VM-2234.
- Keyboard: each Tab stop on the 22 screens has a name and a visible focus ring. The fixes of VM-2052 to VM-2054 hold.
- Contrast at 1280 px: only dimmed values (stale node metrics, switched-off rules) are below 4.5:1.
- No horizontal page scroll and no broken images on the swept screens.

## Not covered yet

The helpers worked for about 10 minutes each before the run had to stop, so most areas are only begun. In this order:

1. **Work flows** (`work`): tasks, board, milestones, memory, workbench, automation, workshops, Needs me and Inbox
   answers, sidebar projects; everything in expert mode; the `bulk` data set (100+ items, right-to-left text).
2. **Errors and links** (`links`): failed and slow requests, 401, offline, refused WebSocket; links to deleted
   entities; nested click targets; Activity, Jobs, History, Search, command palette, Usage and Pipelines as pages.
3. **Connections** (`connect`): SSH key field, Test access, webhooks, secret deletion, AI accounts and Check login, MCP
   dialogs, everything under Nodes (join tokens, macOS card).
4. **Settings** (`settings`): Recent changes and Revert, History & undo, settings search, the actions inside each
   section, project settings beyond General.
5. **Simple mode** (`simple`): mode switch from the phone menu, dark theme, command palette, project settings.
6. **Sweep**: 390 px in dark (both modes), 390 px light in simple mode, task and drawer screens at 390 px.
7. The suspicions below, then those of the VM-1994 report: they were not gone through one by one. The console errors of
   `GET /runs/:id/monitor` (409, 502) were seen again, only with the replay node.

## Findings

<!-- BEGIN report.py -->
| Id | Task | P | Screen | Width | Theme | Mode | Finding | Screenshot artifacts |
|---|---|---|---|---|---|---|---|---|
| SI1 | VM-2503 | P3 | Project > Board (/projects/shop/board) | 1280 | light, dark | both | Board: collapsing a column in simple mode overwrites the Classic columns and Compact cards chosen in expert mode | `01MAFEQXDPY51J3662ZD0ZBKR9`, `01MAFEQXHSJP2QC48JKXZEE8Z7` |
| SI2 | VM-2504 | P3 | Inbox (/inbox) | 1280 | light, dark | both | Inbox: with the Filter row open in simple mode, turning Expert mode on throws up the phone filter sheet over the desktop page | `01MAFEQZ64JYG6D7524NAT6NN7` |
| SI3 | VM-2505 | P3 | Dashboard (/) | 1280 | light, dark | simple | Dashboard: Recent activity says 'No activity yet.' in simple mode when the newest 40 events are system events | `01MAFER0CXA65T0N48P3J6QFSK` |
| SI4 | VM-2506 | P2 | AI accounts (/integrations/ai) | 1280, 390 | light | simple | AI accounts: simple mode says 'login invalid on 1 machine' but offers no way to log in again | `01MAFER1B3XS395VNY85BA8DRV`, `01MAFER1EY30C2FR479FP2APK5` |
| SI5 | VM-2507 | P3 | Needs me (/needs-me), Inbox (/inbox) | 1280, 390 | light | simple | Needs me and Inbox: approval and limit cards end with a lone clock icon without text in simple mode | `01MAFER2EFTRCG3MC79ATFGPBC`, `01MAFER35YQVCC6B6CV2CX89VE` |
| SI6 | VM-2508 | P3 | Task drawer (/projects/shop/board?task=SHO-2) | 1280 | light, dark | simple | Task drawer: Escape in the simple-mode 'More status actions' menu closes the whole drawer, not just the menu | `01MAFER44GPTMKS3527VF8JY21` |
| SI7 | VM-2509 | P3 | Task drawer (/projects/shop/board?task=SHO-2) | 1280 | light, dark | simple | Task drawer: 'Put on hold...' and 'Stop after this task...' open dialogs with other names (Block, Pause after, Add pause point) | `01MAFER55RK2QE6E3054ZEF6XS`, `01MAFER59MS4SR4N9MDK5P8TSZ` |
| SI8 | VM-2510 | P3 | Task drawer > Run this task now (/projects/shop/board?task=SHO-2) | 1280 | light, dark | simple | 'Run this task now...' in simple mode opens a dialog with run mode, model, node, lane and overcommit | `01MAFER67FPQR3M13WY5RNRED9` |
| SI9 | VM-2511 (with SI10) | P3 | Controller chat, Board, Runs, Settings > General, New task, Inbox, Ne… | 1280, 390 | light | simple | Simple mode uses different words for the same thing on different pages | `01MAFER750AJMMNPMP9QDDVFBB`, `01MAFER78ZNJC1NQZCAD8NKNG9`, `01MAFER7CVRAY56QRK92Z0E7FP` |
| SI10 | VM-2511 (with SI9) | P3 | Settings > General (/settings), AI accounts (/integrations/ai) | 1280, 390 | light | simple | The usage-limit choice is 'wait / fallback / ask' in Settings but 'Wait for the reset / Use the other provider / Ask me' on AI accounts | SI10-ai-policy.png (not uploaded) |
| SI11 | VM-2512 | P3 | Settings > General (/settings), project Settings > General | 1280, 390 | light | simple | Settings > General in simple mode announces 7 settings but shows 10, and its Schedule text names settings that are not there | `01MAFER7CVRAY56QRK92Z0E7FP` |
| SI12 | VM-2513 | P3 | Sidebar footer, Expert mode switch (any page) | 1280 | light, dark | both | A failed Expert mode switch snaps back without a word | `01MAFER9XJYG035JBBPYMYQ9B5` |
| CO1 | VM-2514 | P3 | Integrations > Git > Add integration (/integrations/git) | 1280, 390 | light | expert | Integrations > Git > Add integration: the name the dialog suggests for Gitea ('gitea') is always refused, after the form is filled in | `01MAFERBG3H7JRTC3H511CFFVS`, `01MAFERBKXFC44HJ9JWS33STBB` |
| CO2 | VM-2515 | P3 | Integrations > Git (/integrations/git) | 1280, 390 | light, dark | expert | Integrations > Git: a provider added with 'Add integration' does not appear until the page is reloaded, and the failed-test dialog sends the owner to a card that does not exist | `01MAFERD4N1SHGN9YC9BD2RW29`, `01MAFERD8JVV1SCE6GD18XRMS9` |
| CO3 | VM-2516 | P2 | Integrations > Git > Git providers (/integrations/git) | 1280, 390 | light, dark | expert | Integrations > Git: a provider whose token cannot push or merge is shown as green 'reachable', also after Test, while the inbox says it lacks a scope | `01MAFEREAT27MF3DP3A0GEEH08` |
| LI1 | VM-2517 | P2 | Board > Lanes (/projects/sync-music/board?view=lanes) | 1280, 390 | light | expert | Board > Lanes: the link to a lane's run ('dev - running 33 min') opens 'Page not found', because /runs/<id> is not a route | `01MAFERF8AHXE642TV5ZQHAAEB`, `01MAFERFC3670W6W14XGWDJBY3`, `01MAFERFFSCSCPJ8XX69KKY9R8` |
| LI2 | VM-2518 | P3 | Settings > About (/settings/about), target /settings?setting=history.… | 1280, 390 | light | expert | Settings > About: the link 'history.retention_days' in the database table opens Settings with 'There is no setting history.retention_days - it may have been renamed or removed' | `01MAFERGH4H662NBXCEB8SJFDA`, `01MAFERGMZF18NW18MC9SHMZHT` |
| LI3 | VM-2519 | P3 | Project settings > General (/projects/shop/settings?section=general) | 1280 | light | expert | Project settings > General: the 'Overridden here' link 'integrations.roles.repo_host = Built-in' seems to do nothing, its explanation appears below the visible page | `01MAFERJ6ZSVS1TYPGXDSY08HD` |
| SE1 | VM-2530 | P2 | Settings > General > Advanced (/settings?advanced=1) and project Sett… | 1280, 390 | light | expert | Settings: changing a '(default)' row also overwrites the exceptions listed under it, although the page shows them unchanged until Save (a project loses 'test runs: no network') | `01MAFERK8GYXHGX9R2ZHBYS168`, `01MAFERKC9JB3J9QAP4H0TNPYP`, `01MAFERKG6JT5SA4DM4A756E6V` |
| SE2 | VM-2520 | P3 | Settings > General > Advanced > Schedule > Inbox (/settings?advanced=… | 1280, 390 | light | expert | Settings: 'Auto-resolve default (urgent)' shows 0 min although the value is 'never', and no default row of the auto-resolve times can be set to 'never' | `01MAFERKQV8EC5GSTX5Y9Z58DW`, `01MAFERKVMSFMAPW20BK3VVGJ1` |
| SE3 | VM-2521 | P3 | Settings > General > Advanced > Schedule > Work windows (/settings?se… | 1280 | light, dark | expert | Settings > Work windows: typing a time loses the focus after the first number, so '05:30 PM' becomes 05:00 PM and the rest of the typing goes nowhere | `01MAFERMSKQD2P4RCFGWSVVWB6` |
| SE4 | VM-2522 | P2 | Settings > General > Advanced (/settings?advanced=1), number and dura… | 1280 | light | expert | Settings: a number field emptied with Backspace keeps its first digit staged, so Save stores that digit: 'keep task history 90 days' becomes 9 days | `01MAFERNPFDTGCYX4BSJD8MAAJ`, `01MAFERNT9D7AGCN81Y9RV09NS` |
| SE5 | VM-2523 | P3 | Settings > General > Advanced (/settings?advanced=1), rows network.de… | 1280 | light | expert | Settings: after Reset on a '(default)' row the row shows an empty dropdown or '0' until it is saved, instead of the value it goes back to | `01MAFERQDXAXPCKJQH8K7GXSWT`, `01MAFERQJ2CDZNH91M65PP1RNX` |
| WO1 | VM-2524 | P3 | Setup wizard, step 4 First task | 1280, 390 | light, dark | simple | Setup wizard: a page reload on the First task step loses the suggested task title and, without saying so, the project description the first task should carry | — |
| WO2 | VM-2525 | P3 | Setup wizard, steps 3 to 5 | 1280 | light | simple | Setup wizard: Skip marks a project or task that was already created as skipped | — |
| WO3 | VM-2526 | P3 | Projects (/projects) | 1280 | light | simple | Projects page: with an archived project the summary line says '5 projects' while the All chip next to it says 4 | `01MAFERTT44JHM51G906RP1CM2` |
| LE1 | VM-2527 | P2 | Controller with several chats (/controller, /controller?chat=<id>) | 1280, 390 | light | both | Controller chats: after 'Make main chat' the unsent text of the two chats changes places, so a message typed for one conversation is sent to the other | `01MAFERWDC06TAFS8R0VDJ8CB5`, `01MAFERWH64WHPRZH7K5A9Y5HP`, `01MAFERWMYWPRBSYSQF04EKTW6` |
| LE2 | VM-2531 | P3 | Integrations > AI, 'When an account hits its limit' (/integrations/ai) | 1280 | light | both | Keyboard: picking an option with the arrow keys in a choice that saves at once (for example 'When an account hits its limit') throws the focus back to the top of the page | `01MAFERXMP8G4TV0AQ0VWQ4T81` |
| LE3 | VM-2528 | P3 | Project controller and Controller side chat without a session (/proje… | 1280 | light, dark | simple | Simple mode: a controller chat without a session shows the internal name 'controller:<project>' or 'controller:global' in its header | `01MAFERXWMNA6ETBPKD6ZYRYM9`, `01MAFERY0M1FB4FTX1YJ7C4HRR` |
| LE4 | VM-2529 | P2 | Board > + Task (/projects/<slug>/board?new=1) | 1280, 390 | light | both | New task: a click beside the dialog or Escape closes it and throws away everything typed, without asking | `01MAFERZ1KAPYPEJPNN5E386QY`, `01MAFERZ5EZE0VAWMYPJ3N11MN` |

### Unconfirmed suspicions (not filed)

- **simple** · Runs list: a sort by a column simple mode hides (?sort= cost, tokens, node, model) stays active with no header marking it — From code only (ui/sort.tsx:84-98 keeps the sort in the URL, RunsPage sorts with all columns); not tried in the browser.
- **simple** · Board card 'waits for N' counts finished dependencies too — From code only (board/model.ts cardMeta uses depends_on.length); not tried with a done dependency.
- **simple** · Workshop header: the '...' menu with 'Turn into a software project...' has no Escape handler, and its dialog then says 'Promote ... to a product?' — From code only (ProjectPage.tsx PromoteButton); not opened in the browser.
- **simple** · Phone Dashboard line says 'slots' in simple mode when a machine is ready — From code only (DashboardPage.tsx phone KPI line); the seed has no ready machine and no live node was joined.
- **simple** · New task opened in expert mode: Paths typed there are still sent after another device switches to simple mode, where the field is hidden — Seen once (the POST carried paths); needs a switch on a second device while the form is open, and keeping the input may be intended.
- **simple** · Simple mode navigation has no way to reports, digests and update notices — Inbox is an expert entry by SPEC 17.39 and the research left this as an owner question; the answer was not found.
- **connect** · Integrations > Notifications > Add, ntfy: a bad topic is refused with a raw pattern ('Invalid string: must match pattern /^[-_A-Za-z0-9]{1,64}$/'), and an empty topic is not marked as required although the test then says 'Settings.topic is… — Seen in the browser, but each case in one page load only (bad topic 1280 light, shot ntfy-1280-light-badtopic.png; empty topic 390 light, shot ntfynotopic-390-light-notopic.png); not repeated. Cause: packages/master/src/integrations/notify-ntfy.ts:127 (schema…
- **connect** · Integrations > Deploy > Add, Docker host: the help text ends with an internal task number '(VM-1157)' — Text seen once (1280 dark); source packages/shared/src/schemas/integration.ts:260. Cosmetic.
- **connect** · Add a provider account: after a refused API key, Back and another API-key method keep the typed key and the 'refused' error, so the button already says 'Add anyway' and would store the key of one provider for the other unchecked — Only read in the code: packages/web/src/pages/AccountAdd.tsx chooseMethod() resets neither credential nor the create mutation. Not opened in the browser.
- **connect** · Replace token / Re-login of an account ends with the title '<name> added' — Only read in the code: AccountAdd.tsx CredentialDialog renders TestStep, whose title is always '<name> added'. Not opened in the browser.
- **connect** · New project with an existing repository: closing the dialog or editing the URL while the access test runs may still create the project, with the old values — Only read in the code: packages/web/src/pages/repos/RemoteCheck.tsx gate() returns the result of the URL it started with. The caller was not read and nothing was tried.
- **connect** · SecretField, 'Use existing secret': when the vault list cannot be loaded it says 'The vault is empty: paste the value instead.' — Only read in the code: packages/web/src/ui/SecretField.tsx handles isLoading but not the error of the query. Not provoked in the browser.
- **connect** · Notification channel added with 'Add anyway': the promised step 'After Add you pick the events it gets' never comes — Only read in the code: IntegrationsPage.tsx save.onSuccess offers RouteAfterAdd only when the test passed. May be intended (the card has a routing hint).
- **links** · Activity: the row link ('node ->', 'task ->') of an older event still points to a node or task that was removed later, although the id in the text turns into plain text — Code reading only: activityLink() in packages/web/src/pages/ActivityPage.tsx has no exists check for the row link and no exclusion of task.deleted. Nothing was deleted to try it.
- **links** · Activity: events of a deleted project may be labelled 'global' — Code reading only: ActivityRow prints 'global' whenever the project is not in useProjectMap(). Not checked whether that map keeps deleted projects.
- **links** · Activity: type, project, actor and time filters are lost on reload and on Back — Code reading only: ActivityPage keeps them in useState, not in the URL. Not tried in the browser.
- **links** · A broken percent sequence in a task URL (/projects/shop/tasks/%E0%A4%A) may crash the project page — Code reading only: taskPageRef() in packages/web/src/pages/ProjectPage.tsx calls decodeURIComponent without a guard. Not tried.
- **links** · LI3 at 390 px — The page stayed at the top right after the click, but the position of the note was not measured at that width.
- **settings** · Settings, secret rows (seen on controllers.danger_companion_credential): 'Paste value' followed by 'Use existing secret' without typing anything clears the chosen secret (HUNT_CRED became empty, '1 unsaved change') — Seen once at 1280, not repeated. The code explains it: SecretPicker in packages/web/src/ui/SettingField.tsx calls onChange(null) when leaving the paste mode, whether or not something was pasted. Shot: .playwright-mcp/hunt/shots/settings/se-secret-toggle.png
- **settings** · A setting that is being edited and is changed elsewhere meanwhile is overwritten without a warning: 30 staged, 99 saved through the API, the live update refreshed the version, Save stored 30 — Seen once. The row does say 'Changed just now by owner', and it may be intended; no decision was looked up.
- **settings** · Version conflict while saving: with a change through the API just before the PATCH, one try answered 409, a second try ended without a conflict message — The two tries disagree and the test intercepted the request, so the script may be the reason. The 409 message of the save bar was never seen.
- **settings** · While a save is running the model table and the run access ladder stay enabled, although the ordinary rows are disabled — Seen once; a ladder click during the save stayed as an unsaved change afterwards, so no loss was found.
- **work** · Task dialog: using the scrollbar of the page behind the long form may close it and lose the text — Not tested, only read: the backdrop is the scroll container (983 px of content in 860 px) and closes on mousedown on itself (TaskForm.tsx:234); headless Chromium shows no scrollbars.
- **work** · New project: the name hint is wrong when a project in the trash holds the slug, and says nothing about a used name for 'Existing repository' — Seen once each at 1280, simple. With hunt-demo-test in the trash the hint promised 'Folder and repos: hunt-demo-test', the project became hunt-demo-test-2. With Existing repository and the name Shop the hint only says 'The repository will be attached to this …
- **work** · A project in the trash opens as a normal project page with '+ Task' and 'Add one with + Task', without Restore or a link to the trash; the refusal comes only after the form is filled — No Restore control at 1280 and 390, Create task refused once with 'The project is in the trash; restore it first.' The cause in the code was not looked up. Shots: proj-trashed-desktop.png, proj-trashed-phone.png, proj-trashed-task.png (not reviewed by eye)
- **work** · Setup wizard, AI account step: the footnote says 'Settings > Accounts', which may not exist (accounts are under Integrations > AI) — The text is in SetupWizard.tsx:536; whether Settings has or redirects an accounts section was not checked.
- **work** · Setup wizard: the red error of a refused project stays on the Ready check after Skip (SetupWizard.tsx:405 shows createProject.error on every step) — Seen once, with a refusal injected by the test script; the master itself gives a used name a -2 slug.
- **lead** · Phones, expert mode: node, account and project links inside cards are 16 to 19 px high (Runs cards, Jobs cards, Board list, History task link); beside them the whole card opens something else, so a near miss opens the run or job — Measured once by the sweep with the e2e touch-target function at 390 light; not reproduced a second time and not checked by tapping. DESIGN section 6 asks for 44 px; ENTITY_HIT (ui/EntityLink.tsx) exists for this and is not used there.
- **lead** · Inbox, expert mode: the 'Owner checks' filter chip holds a glossary button inside the chip button (nested click targets) — Seen by the sweep on every Inbox screen at 1280; the effect of a click or Enter on the inner button was not tested.
- **lead** · Glossary and Share pages have two h1 headings (the class of VM-2056) — Sweep result only, effect not judged.
- **lead** · Simple mode: a controller chat that is awake but does nothing reads 'working', the same word as a chat that works on a turn — The words come from the design table of VM-2180 (active -> working), so it is a wording question for the owner.
- **lead** · After 'Make main chat' the former main chat keeps the title 'Main chat' although it is no longer the main one — Seen twice; titles move with the sessions by design of VM-2120, and the chat can be renamed.

### Coverage per area

**simple**

- All 29 pages of the simple-mode tables captured in both modes at 1280 and 390, light: text, console errors and layout heuristics (no errors, no horizontal scroll); most screenshots were not looked at one by one
- Text of the simple pages at 1280 read and compared with the design tables
- Looked at closely: Dashboard, Needs me, AI accounts at 1280; Needs me, Inbox, open inbox item, Controller at 390
- Mode switch from the sidebar at 1280 with these open: Inbox filter row, AI accounts Logins per node, Usage ?by/?split, Board Lanes view with filters, unsaved settings edit, Permissions section, chat draft
- Switch from another client with the New task form open (typed title kept)
- Failed switch (HTTP 500)
- Task drawer menus and dialogs, New task and More fields, board ?view=milestones, at 1280
- Links to expert-only pages collected from the 29 pages at 1280 (addresses only, not all opened)
- not covered: Dark theme: nothing checked
- not covered: Phone menu and More: the Expert mode switch was not operated at 390
- not covered: A second browser tab and reload after a switch
- not covered: Command palette and most of Search in simple mode
- not covered: ?setting= links and the project settings sections beyond General
- not covered: Task page, run page tabs, drawer edit form and controller chat menus: text only, not operated
- not covered: Workshop pages beyond the overview text and settings text
- not covered: Systematic comparison of expert mode with the state before these commits
- not covered: Live runs on a ready machine (no live node joined)
- not covered: Findings SI1, SI2, SI3, SI6, SI7, SI8 and SI12 were reproduced once only, at 1280; their cause is confirmed in the code

**connect**

- Integrations: all eight tabs loaded at 1280 light and 390 dark, expert mode: overflow and raw-text heuristics and console clean; screenshots looked at only for Git (1280), Registry (1280) and AI (1280, 390)
- Integrations > Git > Add integration with a Gitea stand-in (1280 light, partly 390 dark): test 401, missing scopes, edited after and during a test, double click on Test and Add, 409 on save, failed test after save, Remove from the Git providers list
- Integrations > Notifications: ntfy add with stand-in (1280 light), routing step, failed and sent test message, Settings > Notifications table afterwards
- Add dialogs of Registry (Harbor), Notifications (ntfy, Email, Telegram, Matrix), Trackers, Deploy, Secrets: text of the empty form read at 1280 dark, not submitted
- not covered: Simple mode: nothing checked
- not covered: SSH key field, host key trust, Test access, Add repo, repo settings, New project (VM-2176, VM-2185)
- not covered: Install webhooks and deliveries on Repos & Git (VM-2195)
- not covered: Container registry card actions and test (VM-2191), only the page seen
- not covered: Secrets sections global and per project, deletion with users, 'needs secret X' (VM-2190)
- not covered: AI accounts: Check login, add account dialogs, model pickers, pool order, menus (VM-2209, VM-2218, VM-2189)
- not covered: MCP: add, test, edit, import (VM-2186)
- not covered: Nodes: Add node, join tokens, list, node page cards, macOS card, cordon, drain, remove (VM-2196, VM-2170)
- not covered: Integrations: edit, rename, enable switch and delete on a card, roles, issue intake, secrets integration refs, + Provider dialog
- not covered: Error answers 500 and slow of the save calls; 400 seen only for the ntfy topic, 409 only for the Gitea name

**links**

- Link targets, 1280 px, light, expert mode: one example of each of 198 distinct internal link targets of the seeded master opened by URL; checked by script on final URL, title, headings, selected tab, open dialog, highlight and console, not by looking at each screen
- Setting deep links (?setting=, ?group=): 5 looked at more closely at 1280 px; LI2 and LI3 also clicked at 390 px
- not covered: Whether filters in link targets really filter (?milestone=none, ?lane=, ?project=, ?kind=) and whether each ?group= link lands on its group (only group=safety was seen to scroll)
- not covered: Links to deleted or archived projects, tasks, runs, nodes, accounts, pipelines, milestones, lanes, integrations, secrets, chats
- not covered: Nested click targets (click, middle click, Enter)
- not covered: Names with slashes or non-Latin letters inside URLs
- not covered: Links from global pages into internal projects
- not covered: Links inside Inbox item texts, digests and push messages beyond those present in the seed
- not covered: Activity, Jobs (drawer, retry, cancel), History (filters, undo, preview), Search, command palette, Usage (ranges, metrics, breakdowns, project filter), Pipelines (editor, runs, run page, delete), glossary, share page: not tested as pages, at most opened as link targets
- not covered: All of part 3: failed requests, slow and stale answers, 401 in mid-session, offline, WebSocket refused, unsaved input, double submit, back and forward, reload with a dialog open, unknown ids in URL parameters
- not covered: Simple mode, 390 px and dark theme, apart from the two clicks at 390 px named above

**settings**

- Settings > General Advanced, 1280 light expert: 13 edits of different kinds (switch, number, slider, duration, chips, time, time range, tokens/share, feature on, default row, checklist, model rule) in one save, compared with GET /config?effective&explain and most of them again after a reload
- Settings > General Advanced, 1280 expert: Reset of 5 keys, invalid numbers (Save blocked, message names the setting), Discard, a value equal to the default is not staged
- Unsaved changes, 1280 expert: kept over section switch, Back, a sidebar link and Back, reload; shown on Integrations > Notifications too
- Default rows of per-mode groups: global and project, 1280 and 390, light, expert
- Work windows and quiet hours: typing with the keyboard, 1280, light and dark
- All 16 global and 12 project sections opened once at 1280 light expert: no failed requests and no console errors; screenshots taken, but only two of the three images of General were looked at
- not covered: A look at the screenshots of every section except General; layout at 390 px and dark theme of all sections; simple mode everywhere, including the switch of the mode with unsaved changes (the script failed there)
- not covered: Recent changes and its Revert, History & undo, the settings search, ?group= links, unknown and old section names
- not covered: Model table, run access ladder, verification level, guard level and notification table beyond one click; JSON editor (only opened and cancelled)
- not covered: Security (password, sessions, trusted networks), permissions, tools, automations and schedules, skills, prompts, rules, templates, notifications, preview DNS, secrets, API tokens, updates and backups, diagnostics, about: only opened, no action tried
- not covered: Project settings: only General's network default row was changed; integrations, mcp, skills, prompts, rules, tools, registry, repos, secrets, permissions, danger zone, export, test machines, full access: only opened

**work**

- Setup wizard: wrong code, short and differing passwords, reload on step 1, code without dashes, every Skip and Back, refused project, description project, reload on step 4, ready check; 1280 light and 390 dark, simple mode
- Dashboard checklist with no node and no account (1280, 390), add an API key account, first run on a replay node until the checklist disappears (1280); simple mode. The run was started through the API: Start the first run stayed disabled because the replay node has no Docker
- Projects, simple mode, 1280 light only: list, New menu, New project hints (used, emoji, CJK, long Cyrillic names), create, rename (empty, Arabic and emoji), pause now, resume from the row menu, archive, unarchive, delete, trash, restore
- New workshop dialog: opened, not submitted
- not covered: Expert mode: nothing in this area
- not covered: Bulk data (100+ items, long and right-to-left text): never started
- not covered: Tasks: all New task fields saved, attachments, dependencies, subtasks, edit, status actions, undo, delete
- not covered: Board: Kanban, List, Lanes, Milestones, drag and keyboard moves, filters and their URL, card menus, drawer and task page, Run now, review and waiting states
- not covered: Milestones, lanes, memory, workbench (files, terminal, containers), runbooks, schedules and rules, workshop overview and promote
- not covered: Needs me and Inbox: every card kind, answers, undo, snooze, mute, bulk, swipe, deep links, filters, archive
- not covered: Sidebar projects (VM-2155): More, pin, reorder, context menu, collapsed rail; Projects sort and pinning
- not covered: Projects on the phone (except the trashed project page) and in dark; templates other than Generic; creating a project from an existing repository; creating a workshop; pause when the work is done; Delete now
- not covered: Setup wizard: rate limit after many wrong codes, malformed time zone or address, unfinished login, existing repository, Start the first run from the wizard; dark at 1280 and light at 390

**lead**

- Sweep (sweep.mjs, layout, console, contrast, nested targets, names): every seeded screen at 1280, light and dark, simple and expert mode; run pages of every seeded mode and status at 1280 in expert mode
- Sweep at 390, expert mode, light: about 112 of 138 screens (stopped for memory); contact sheets looked at for 28 of them
- Live runs with a replay node: Dashboard, Runs, Board, drawer, run page, node page, Usage (1280, expert) and Dashboard, Runs, Board, run page, Projects, project controller (390, simple): each page equal to its reloaded version after the run
- Controller with several chats: new chat, first message, unread mark, session end, make main (1280, and make main at 390)
- Keyboard walk with Tab: 22 screens at 1280, expert mode: every stop has a name and a visible focus ring, none is covered
- not covered: 390 dark in both modes, 390 light in simple mode, task and drawer screens at 390
- not covered: Controller chats: rename, close, limit of 5, drafts with attachments
- not covered: Reduced motion, zoom 200 %, real screen reader

<!-- END report.py -->
