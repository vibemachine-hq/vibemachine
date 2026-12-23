# Web UI bug hunt, 22 December 2026 · VM-2223

<!-- BEGIN summary -->
**231 bug tasks filed** in the backlog of M33 (labels `ui`, `bug-hunt`) for 236 confirmed findings: 0 P1, 66 P2, 165 P3. 32 unconfirmed suspicions are listed apart and not filed.
<!-- END summary -->

**This hunt is finished.** The owner ended it on 2026-12-23: enough was found, and the areas not covered are accepted as they are. Twenty-two runs
worked on it (`01MAFDTB`, `01MAFEXD`, `01MAFG6G`, `01MAFGVP`, `01MAFHFX`, `01MAFJYF`, `01MAFM6S`, `01MAFNWN`, `01MAFQ81`, `01MAFRS5`, `01MAFT5E`,
`01MAFVMR`, `01MAFWJB`, `01MAFXCX`, `01MAFY7X`, `01MAFZC0`, `01MAG0MH`, `01MAG1MR`, `01MAG2R7`, `01MAG4TS`, `01MAG5Z4`, `01MAG79D`, builds `28f1b59ed` to
`b91f08a49`, the same product code). The section "Not covered (accepted)" lists what was left out. Every task is in the backlog: the owner reviews
the list before any of them becomes ready (decision of 2026-12-22).
This report contains no product changes.

Two more findings are described only in their tasks: VM-2567 (P2, second run) and VM-2639 (P2, tenth run).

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
- **Second run.** Three helpers with narrow areas (repos and secrets, nodes and AI accounts, errors and links), each with
  its own master and an open browser (`drive.mjs`); the lead did tasks, board, lanes, milestones, inbox, the 390 px sweep
  and one check in other time zones. The lead read every helper finding before filing it and repeated the ones seen once.
- **Third run.** No helpers: the lead read the code of memory, automation, runbooks, pipelines, workbench files, the
  sidebar and the inbox discussion, then tried each suspicion on two masters at the same time (`flows`, ER14).
- **Fourth run.** No helpers: the lead read the code of permissions, rules, prompts, tools, tokens, preview DNS, MCP, the
  node page, new workshop and pipeline runs, and tried the suspicions on two masters, one with a replay node (CO4, CO5,
  SE6 to SE10, NO12, FL11; all at 1280 light in expert mode). FL11 and NO12 were seen twice there; the fifth
  run repeated the others.
- **Fifth run.** No helpers: first the seven findings of the fourth run that had been seen once were repeated at another
  width, theme or master, all seven hold (the skill editor half of SE7 is still only read in the code). Then the settings
  search, pipeline runs, milestones, touch gestures, the workbench with a scripted node, MCP and project deletion (SE11,
  FL12 to FL14, CO6). Touch was sent through Chromium's own input, not on a real phone.
- **Sixth run.** No helpers: workshops, milestones, pipeline triggers and approvals, permission presets, node drain and
  removal, export and import, and a first pass over the suspicions (FL15 to FL17, WO13, SI13, RE15). `silent.mjs` clicked
  the controls of about 30 pages while every write was refused, to find actions that fail without a word.
- **Seventh run.** No helpers: about a dozen of the open suspicions were tried (SI14, SE12, NO13, FL18), a text scan of all
  screens (WO14), the UI over plain HTTP (WO15), Back and the scroll position (ER15), the New chat dialog (FL19), and edit
  forms while the thing they edit changes elsewhere (FL20, FL21). A monkey made about 1,250
  counted random actions, plus three runs of a minute before it counted, and found no crash. Layout at 768 and 1024 px was measured and handed to the looks audit VM-2224 as notes.
- **Eighth run.** No helpers: about twenty of the open suspicions were settled, then three patterns were followed: fields that
  rewrite what they hold, unsent text when a drawer or page moves on to another object, and browser clock and keyboard
  layout (RE16, RE17, NO14, ER16, FL22 to FL27, LE6, LE7). Each was seen at least twice, most at both widths.
- **Ninth run.** No helpers: a scan that lets one read of a page fail or hang while all others answer (`failone.mjs`; ER17), rules and
  chats on real runs of a replay node (FL29, FL30), pipeline triggers (FL28), and one old suspicion (CO7). It also added
  measured cases to VM-2550: rules, schedules and runbooks do not refresh either.
- **Tenth run.** No helpers: leaving a page while something is sent or uploaded (FL31 to FL33), the file browser with a real node,
  containers with injected data (NO17, NO18), the task form with visible scrollbars (FL34), Share, mirrors, texts that name the wrong
  place (WO16), the failed-read scan on 26 more screens, and more of the suspicions (NO15, NO16, ER18, RE18). Each finding was seen at least twice.
- **Eleventh run.** No helpers: two new scans, one that types into every field with real key presses (`typescan.mjs`; FL38) and one that
  opens every dialog with the keyboard (`dialogscan.mjs`; FL40). Then leaving the settings while a save runs (SE14), the built-in
  registry's address (SE13), attachments and one-click deletes (FL36, FL37), text composition (FL39), and the failed-read scan on 27 more
  screens (inbox items, workshop, terminal, tasks and drawers), which found nothing new. Each finding was seen at least twice.
- **Twelfth run.** No helpers: the lead listed the UI source files that no part of this hunt had named and read about forty of them. That
  gave the request cards of the chats (FL41 to FL43), bulk actions and the long press in the inbox (FL44 to FL46), a queued message that is
  being edited (FL47), dialogs inside clickable rows (FL48) and Revert of a key with a dot (SE15). Both newer scans ran in simple mode on
  about 45 screens. Each finding was seen at least twice.
- **Thirteenth run.** No helpers: the lead read about 45 more of the unopened source files and tried what looked wrong. That gave the live
  view of Workbench > Browser with a real Chromium behind the page (WO17 to WO20), the terminal target (WO21), the run list of the node charts
  (WO22), the Nix update dialog and the backups sentence (SE16, SE17) and the project filter of Needs me (FL49). Each finding was seen on both
  masters: the workbench, Usage and Nix ones only at 1280 px (light and dark), FL49 and SE17 at 1280 light and 390 dark.
- **Fourteenth run.** No helpers: the lead read the rest of the list of unopened source files (about thirty) and tried five suspicions on
  two masters at the same time, each with a joined node: the terminal with a real node shell (WO23), the flaky tests card (FL50), the
  anchors of the Automation tab (FL51), Config as code (SE18) and the self-test (SE19). All were seen on both, at 1280 light and 390 dark.
- **Fifteenth run.** No helpers: about a dozen suspicions were tried on two masters at the same time, then three patterns were followed: the
  page that reloads itself after an update (FL55), the service worker (ER19), and edit round trips, where an object with every field set
  through the API is changed in its form and compared (FL58, FL59). All 13 findings were seen on both masters, at 1280 light and 390 dark, in
  expert mode. Test causes: a refused request (FL53, SE20), a changed build id in the health answer (FL55).
- **Sixteenth run.** No helpers, two masters at the same time (1280 light, 390 dark), later each with two replay nodes. Three things were new:
  axe-core over every screen (`axescan.mjs`: expert mode on both, simple mode at 390) and a look at forced colours (LE8, LE9); fixed
  row limits that make a page say something wrong (FL61, RE20); errors of one action that stay after another one worked (SE22). The rest came
  from the list of suspicions (RE19, WO24 to WO27, FL60). Test causes: messages, mirror jobs and pull request links written into the test
  database (FL61, RE20), refused requests (WO24, SE22). WO27 and the chat titles of FL61 were seen at one width only.
- **Seventeenth run.** No helpers, two masters at the same time (1280 light, 390 dark). Pages left open were watched against the clock (WO28, WO29),
  the pipeline triggers were tried on a real milestone (FL62), and the add dialogs of Trackers, Deploy and Registry were saved against a small stub
  server (CO10, CO11). All five were seen on both masters, in expert mode. Test causes: scroll anchoring switched off for the lost place in WO28, a
  stub as Jira and Portainer (CO10, CO11).
- **Eighteenth run.** No helpers, up to six masters at the same time (1280 light, 390 dark). A new scan compared every screen, left open for three hours
  of browser clock, with its own reload (`clockscan.mjs`; it found more places of WO29, no new cause). Two fresh installs with a plain node without
  Docker gave FL63, NO19 and SE23. The rest came from the suspicions (FL64, LE10), from the fixed row limits (FL65) and from reading the deletion dialog
  (FL66). All seven were seen on both masters; LE10 only at phone width. Test causes: the node's check for systemd was answered with yes (FL63, NO19),
  the hidden, suspended and ended page came from Chromium's own controls (FL64), the 105 milestones were made through the API (FL65).
- **Nineteenth run.** No helpers, two to four masters at the same time. New: Firefox 157 and WebKit 27.2 from a Playwright server in Docker (`engines.sh`), first
  a layout comparison with Chromium (`enginescan.mjs`), then what differs in behaviour (FL67, notes on VM-2522, VM-2651, VM-2708). Safari's rule that a click never
  focuses a button is left out of WebKit's Linux builds, so a script added it (checked against WebKit's source). A round trip of every global, project and
  node setting (`setscan.mjs`) found only SE24. The rest: the phone's Back button (FL69), an archived project (FL70), files shared into the app (FL71), Markdown
  (FL72), a menu (FL68). Each was seen on both masters: FL67, FL69 and FL71 only at 390 px, FL68 only at 1280 px, the others at 1280 light and 390 dark. No iPhone,
  Mac or Android phone was used.
- **Twentieth run.** No helpers, four masters (1280 light and 390 dark), two of them with a scripted node and a run that stays alive. Three patterns in the
  code gave most of it: dialogs that close before the master answered (FL74), a dialog inside a card that disappears (NO20), forms that submit again on a
  second Enter (FL76). The rest: fixed row limits (FL73, SE25), a live view that stops asking after one failure (ER20), and drag and drop, the
  terminal and the file viewer in Chromium, Firefox and WebKit (FL75, the same in all three; nothing differed between the engines). All seven were seen on
  two masters; FL75 only at 1280 px. Test causes: 230 and 520 screenshots written into the test database (FL73), an aborted request and a priority change through the API (FL74),
  made-up monitor answers, one of them aborted (ER20), 216 secrets through the API (SE25), an answer that took 0.4 s (FL76). The machines of NO20 were offline.
- **Twenty-first run.** Three masters, two of them with the scheduler on and watched at the same time (1280 light, 390 dark). The open points came first: a schedule
  that fires (FL77), the macOS card, the MCP install (CO12), Enter twice, radio settings, dialogs in Firefox and WebKit. Then patterns nobody had tried: browser language
  (a note on VM-2692), full or blocked storage, odd address parameters (`urlscan.mjs`), HTML error pages of a proxy, memory over repeated navigation, layers on top of a drawer
  (`nestscan.mjs`) and a live connection that goes silent (ER21). Only the last one and the language found something. SI15 came from reading the notification table. All four new
  findings were seen on both masters. Test causes: no connected node (CO12, FL77), messages of the WebSocket swallowed in the browser (ER21), macOS facts written into the test database.
- **Twenty-second run.** Two masters at the same time (1280 light, 390 dark); ended by the owner's decision. The lead read the Dashboard, the sidebar projects, the
  lanes and most of the runs list and the containers page again and tried what looked wrong (FL78 to FL82, LE12). All six were seen on two masters: LE12 only at 1280 px,
  the failed read of FL78 only once at 1280 px (its slow read at both widths). Test causes: a delayed or refused read of the preferences (FL78), the start and the limit of a
  run and 61 short runs written into the test database (FL79, FL82), the inbox items hidden there (FL80), a refused call (FL81).
- **Each finding** has its steps, its cause in the code (file and line) and screenshots in its task. Findings of the
  earlier rounds (VM-1222, VM-1722, VM-1959, VM-1994) and of the core hunt VM-2222 were excluded with
  `vibem task similar --all`.

## Tooling (reusable)

- `start-master.sh <port> <dir> seed|bulk|noseed`, `live-node.sh <port> <node-home>`, `observe.mjs`: as in VM-1994.
- `sweep.mjs <port> <simple|expert> [--only <regex>] [--views …] [--themes …]`: about 1 minute per width and theme.
- `live.mjs <port> <desktop|phone> <simple|expert> <tag> <mode> name=path…`: about 90 s, most of it the run.
- `TRANSCRIPT=scripted VIBEM_TEST_SCRIPTED_DEV=$PWD/scenario-hold.yaml ./live-node.sh <port> <new home> <name>`: a node
  whose dev run clones the repo, commits test files and stays alive for 15 minutes (workbench). It needs an account the
  master takes as valid (`POST /accounts` with a fake API key). Never reuse the home of a replay node for it: the fifth
  run did, and the sessions started the real `claude` of the container. It had only fake keys, so every call ended with
  401 and no tokens. The script now takes provider CLIs off PATH.
- `drive.mjs <listen-port> <master-port>` keeps one browser page open; `do.sh <listen-port> <<'JS' … JS` runs a piece of
  JavaScript in it (page, API calls, screenshots). Much faster than a script per check, state is kept between steps.
- `both.sh < piece.js`: the same piece in two open browsers at once (ports 4101 and 4102, see its head); `W` in the piece names the shots.
- `silent.mjs <port> <desktop|phone> <start> <count> path…`: refuses every write with 403, clicks each control and lists the
  clicks whose request failed while the page said nothing. Four tabs take about 2 GB: run one at a time. It prints no
  end marker, so a run cut by `timeout` looks like a finished one.
- `textscan.mjs <port> <simple|expert>`: opens every screen (about 40 s) and lists raw values, ids, machine markers, bad
  plurals and leftover punctuation.
- `lan.mjs <port> [sweep] < piece.js`: the UI at `http://vibemachine.example:<port>`, which is no secure context, as on a LAN.
- `widths.mjs <port> <simple|expert> <width> [theme]`: layout at other widths. Its `overlap` lines are mostly truncated text.
- `monkey.mjs <port> <seed> <seconds> <desktop|phone> <simple|expert> [regex]`: random actions; prints crashes, page errors
  and raw values with the last actions, and at the end how much it did. It really saves and deletes: give it its own master.
- `failscan.mjs <port> <fail|slow> <simple|expert> [regex] [tabs]`: all reads of a screen fail or hang. A failed project read
  hides the rest of a project page, so `failone.mjs` finds more.
- `failone.mjs <port> <fail|slow> <simple|expert> <regex> [tabs]`: one read at a time (403, not retried). About 20 screens and
  130 reads take 2 to 4 minutes with 4 tabs: run it in the background, it prints as it goes. Many lines are only a missing
  detail; look for lines after `+` that state something. Confirm with a 500.
- `typescan.mjs <port> <simple|expert> <regex> [tabs] [desktop|phone] [shard]`: types into every field of the screens and of their
  New/Add/Edit dialogs and prints fields that lose the focus or change the text. Stops after 45 s and names what is left.
- `dialogscan.mjs <port> <simple|expert> <regex> [tabs] [desktop|phone]`: opens every dialog and menu with Enter and checks the focus
  (in, kept by Tab, back after Escape). Stops after 45 s; five screens per call are enough. 'focus not moved in' for Filters, Board,
  Session stats and Compact is a popover that is no modal, not a finding.
- Only four browsers run at once and `drive.mjs` keeps one each: with two of them open, start two scans at most.
- Visible scrollbars: headless Chromium hides them. Launch with `ignoreDefaultArgs: ['--hide-scrollbars']` and
  `--disable-features=OverlayScrollbar` to test what a desktop user drags (FL34).
- `live-browser.js`: sent with `do.sh`, it routes Workbench > Browser of the open page to a real headless Chromium with a debugging port, so
  the live view works without Docker on a node. Its head says how to start it.
- `lag.mjs <listen-port> <master-port> <ms>`: a slow link in front of a master (WO23). A node joined with `live-node.sh` also gives a real node
  shell in Workbench > Terminal, without Docker.
- `axescan.mjs <master-port> <axe.min.js> <out.json> [view] [theme] [mode] [forced]`: axe-core over every screen, grouped by rule; axe-core is
  installed outside the repo. `forced` takes screenshots in forced colours instead.
- `clockscan.mjs <port> <simple|expert> <hours> <regex> [tabs]`: opens screens, moves the browser clock ahead, lets the page's timers run and prints what
  differs from the same page reloaded. Stops after 35 s: give it 10 to 15 screens and run three or four at once. The master keeps its real clock.
- `engines.sh up|down`: Firefox and WebKit from a Playwright server in Docker; with `HUNT_ENGINE` and `HUNT_PW_WS` set every script that uses `lib.mjs` runs in
  that engine. `HUNT_SAFARI_FOCUS=1` adds Safari's focus rule. Firefox has no phone emulation. Close other browsers of the server before a scan: it has 2 GB.
- `enginescan.mjs <port> <simple|expert> <desktop|phone> <light|dark> <regex> [tabs]`: each screen in Chromium and the other engine, prints what differs. About 25
  screens in 50 s with 2 or 3 tabs. An `ERROR ... Browser closed` means that the server ran out of memory.
- `setscan.mjs <port> <path> <select|number|toggle|radio|time|text> [first] [count] [batch]`: changes settings in batches, saves, reloads and prints what is not
  shown as it was set. A unit that falls back is by design. It changes everything: a master of its own.
- `urlscan.mjs <port> <desktop|phone> <shard>/<shards>`: opens 20 screens with odd values in every address parameter and prints crashes, page errors, raw values and empty pages. 344
  addresses: use three shards or more, each stops after 50 s.
- `nestscan.mjs <port> <desktop|phone> <simple|expert> <esc|out> <path>[>>text that opens the drawer]…`: opens the dialogs and menus of a drawer and closes them with Escape or a click beside
  them; prints when the drawer closed too or the focus was lost.
- `start-master.sh` with `SCHED=1` starts the master with the scheduler on (schedule triggers fire then).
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
- A session that ends elsewhere and a note sent offline: nothing typed is lost and the page says what happened. The fixes
  of VM-2089 and VM-2090 hold.
- No horizontal page scroll and no broken images on the swept screens.
- Sixth run, each tried once at 1280 px: permission presets and dangerous grants with their expiry, notification table,
  pool order, drain to cordoned, approval of a pipeline run, project export and import, a task or milestone deleted
  elsewhere while it is open, refused WebSocket (the page polls), model picker with an unknown model.

- Seventh run: error text on nearly every write (only the known account switch fails silently, also at 390 px in simple
  mode, the first 30 to 40 controls of 12 pages), a new page or section opens at its top, a registry can be added (test adapter), a template deleted
  elsewhere, the model picker's hint for a model of the other provider, edit forms of tasks and milestones (they keep the
  version they were opened with; read in the code).
- Eighth run: switching the project while a controller message is being sent or edited, answers held for Undo when the tab
  is closed (read in the code), provider and sign-in switches in the integration dialogs, mode switch on the phone.
  Dropped as intended: Memory sorts only the loaded rows (DESIGN section 4), Escape in the inbox note (the field says so).

- Ninth run: E1 to E3 of VM-1994 hold when all reads fail or hang (no zero counts, no 'not found', a Retry where there was one).
  Pressing Enter twice sends two requests in the lane and milestone dialogs, but the master refuses the second and the
  dialog closes normally; in the other create forms the code blocks it (read). Also fine, each tried once: secrets export
  and import, inbox mute and unmute, import into an existing project, chat drafts across tabs. Dropped: mute after 'Got it'
  shows no Unmute (it does).

- Tenth run: time limit buttons of a live run, 18 pages at 200 % zoom, the image viewer (read), the file browser with a live run (big, long, binary,
  empty, non-Latin and missing files, diff of 30,000 lines, search with a jump far down, downloads), a message to a chat whose node is gone
  (refused, the text stays), a similar task in Share and New task ('Create anyway'), skipping a held tool update, how artifacts are served.

- Eleventh run: about 590 fields keep what is typed (known exceptions: Search, VM-2542; pipeline fields, VM-2617; model names in the policy
  rules drop a space, which a model name never has); page titles, one language and an h1 on 18 screens; sorting compares values, not texts (read);
  a project setting saved and reset in simple mode at 390 px. Dropped: the second quick click in the MCP table is VM-2599.

- Twelfth run: about 170 fields typed into in simple mode (settings at 390 px, project settings and integrations at 1280 px), about 80 dialogs
  and menus opened with the keyboard in simple mode at 390 px (only the known loss of VM-2652). Needs me 'Accept all recommended' counts
  right and lists each answer. Read without a finding: container clean-up, backups, password, secret and login cards, model picker, image
  viewer, live lists, config sync, held updates, run access. The inbox reason dialog sits outside the clickable card, so FL48 does not apply to it.

- Thirteenth run: a tool pin and a Nix pin that are set in the same visit are both kept on Save. Read without a finding: file viewer, run
  artifacts, run log, database card, registry usage, master updates, secrets import and export, templates, node mounts, MCP settings, import and
  MCP for agents, project deletion, run access, first-run checklist, setup-token login, model picker, scheduler lines, milestone graph.

- Fifteenth run: edits of an untouched field keep everything in pipelines, runbooks, tasks and lanes; a runbook run opens its chat; Cancel of a
  pipeline run; the runbook form names an input that the steps use but nobody added; the drawers of jobs, tools, MCP servers and lanes and the
  inbox keys do not react to keys meant for a dialog or a select (read). Dropped: 'changes requested' of GitHub is translated by the master.

- Sixteenth run: time, size, token and money texts at their rounding limits (about 25 helpers; only the one of FL60 is wrong); deleting an MCP
  server takes it out of the projects' lists; Pause and its two choices in the
  phone's project menu. Dropped: a palette hit of the Controller opens its run page, which has 'Open controller'; the password hint calls itself
  rough; the board's chip for a deleted milestone can be cleared. The used join token that stays listed is a note on VM-2550.

- Seventeenth run: E4 (eight sections of the project settings), E8 and E9 of VM-1994 hold; eleven links of the kinds the master writes into
  notifications and digests open the right page; every CLI command named in the UI exists; odd text (quotes, markup, spaces) in twelve add dialogs, none
  answered with a raw error; Dashboard and Usage agree on today's cost and tokens; the built-in registry's namespace can be cleared; editing a Jira,
  Portainer and OCI integration changes only what was edited; the settings of a node send only the changed keys (read).

- Eighteenth run: project settings Rules (typed, saved twice, reloaded, also Cyrillic), Registry (switched to none), Permissions (a cell set and put
  back to inherit); a project skill created and switched on; a tag trigger fires on a pushed tag; the failed-read scan on the pipeline
  pages, Add node and, in simple mode, on 90 of the 392 reads of the project settings; the global chat list reads again when a run starts and ends
  (measured), and the events the terminal's target list waits for do arrive under their names (that list itself was not watched). Dropped: '... and N more (System tab)' names
  a tab that exists; a deleted skill's name in the mode lists is cleaned up by the master (read, VM-234).

- Nineteenth run: E7 and E10 of VM-1994 hold (a refused WebSocket says 'No live updates' and a new task appears after 13 s; a broken field stops one page, not the
  app). Layout in WebKit (390 dark: about 60 screens) and Firefox (1280 light: settings, project settings, nodes, inbox) equals Chromium. Round trips: about 200
  controls of Settings > General, about 200 of the project settings, 34 fields of a node (the one round of radio groups broke off). Filters keep their state on reload on
  20 pages, except the ones of Settings > Tools. The ten CSV files of Usage match their cards. Settings staged in two tabs do not disturb each other. Menus of
  the project and task pages close with Escape under Safari's focus rule. Job log download works in all three engines. Dropped: a file dropped beside the chat box
  opens in a new tab (the browser's own way); a typed note on a question that is answered elsewhere is gone, but the card says 'resolved'.

- Twenty-first run: a schedule trigger fires at the full minute and waits when approval is on, and the open page of its run follows. The System tab of a Mac (version, Xcode, SDKs, simulators, what is not
  enforced) at both widths, with made-up facts. Enter twice sends one request in New task and in an inbox reply (the submit button of the form is disabled meanwhile; the join token forms
  have the same, read); Enter in an unfinished lane form names what is missing. The 29 radio groups of Settings and of the project settings keep their value (without the run access ladder, which asks
  first). Reverting a version of the Prompt builder says that unsaved edits are replaced. 33 pages with a full browser storage show no page error. About 310 odd addresses: only a section named
  `constructor` or `__proto__` breaks a page, which nobody types. A proxy's HTML page on a write reads 'Payload Too Large'. 15 rounds over ten pages leave the number of page nodes and listeners as it was. About 35 layers on
  the task, MCP and tool drawers: only VM-2508 and VM-2652. Dialogs of memory and inbox in WebKit and of the controller in Firefox: only the known popovers. Ctrl+click and selecting text in rows are handled (read, ui/rowlink.tsx).

## Not covered (accepted)

The owner ended the hunt with these areas open (decision of 2026-12-23). They need no further run. The areas' own lists at the end of this report have the details.

1. **Work flows** (`work`, `flows`): workspace, run and container terminals (they need Docker on the node; the node shell is done), undo of
   an attachment through History, the pipeline trigger CI (schedule works, twenty-first run).
2. **Settings** (`settings`): project settings: Prompts (read only) and presets; the rest was used in the browser. Whether a project's 'Update channel' and 'Send messages with' do anything (suspicion below).
3. **Errors** (`errors`): slow saves: leaving a page while a save runs was tried in the chats (FL33) and the
   settings (SE14); the editors of pipelines, prompts and skills lose what is typed during a save or on leaving in any case (VM-2597, VM-2589, VM-2685). The scan for one failed read
   covered about 100 of 150 screens; in simple mode the 143 different reads of the project settings were tried in the twentieth run (seeded project `shop`);
   the provisioning page was only read (a failed refresh replaces it, the pattern of VM-2575).
4. **Nodes and connections**: the MCP install with a connected node (without one: CO12); a real Mac. The edit forms of
   schedules, rules, runbooks, repos, accounts and integrations keep the version they were opened with (read), so a change made elsewhere is
   refused there and not overwritten.
5. **Live updates**: page listeners that compare `e.type` with a type the master wraps as `activity` (FL30, VM-2550). Still only
   read: TerminalPane.tsx:123.
6. **Simple mode** (`simple`): more actions in the project settings, the areas above. The scans `typescan.mjs` and `dialogscan.mjs` ran in simple
   mode on about 45 screens; at 1280 px the run pages, `set-advanced` and the project pages of the other projects are only partly done.
7. **Time zones**: Usage (VM-2540, VM-2549); the other pages with dates showed nothing wrong at a first look, AI accounts label UTC days as UTC.
8. The suspicions below, then those of the VM-1994 report. The console errors of `GET /runs/:id/monitor` (409, 502) were
   seen again, only with the replay node.

9. **Source files**: the list of unopened files is done after the fourteenth run. What was only read there and looks wrong is among the
   suspicions below.
10. **Fixed row limits** (new): `limit: 50` to `limit: 500` without `next_cursor` in the web code. FL61, RE20 and FL65 came from there. The twentieth
   run tried attachments (FL73), secrets (SE25) and long job logs (VM-2536, known). Not tried: 100 nodes or accounts in pickers, 500 open inbox items on the board.
11. **Round trips**: the forms of schedules, repos, accounts and milestones were read in the sixteenth run (what is wrong there is
   VM-2577 and VM-2555) and again in the twentieth (only the milestone form's criteria, a note on VM-2687); not tried in the browser. Notification taps (`sw.js`, read: a tap routes the open page away, also with typed text) need a browser
   that grants the permission.
12. **Pages left open** (new): WO28 and WO29 came from watching pages against the clock. The eighteenth
   run did this for every screen with a moved clock; the master's clock stood still, so what the master ends itself (a limit, a danger switch, midnight) was
   not seen. Not tried: a laptop that wakes from sleep.
13. **Other engines**: the twentieth run compared about 10 screens in simple mode and the run, task and drawer pages, and used drag and drop, the node terminal and the
   file viewer in Firefox and WebKit: no difference that matters. `typescan.mjs` and `dialogscan.mjs` ran there on about 20 screens, several of them cut by the time limit
   (the twenty-first run did the dialogs of memory and inbox and the fields of inbox and New task in WebKit, the dialogs of the controller in Firefox; the browser server crashed on Needs me).
14. **Overlays and Back**: tools, tasks, jobs, milestones and inbox items have an address and close on Back (jobs and milestones only read); the MCP server drawer does not
   (note on VM-2715). The setup wizard was only read: Back leaves the app, its step is kept for the tab, typed text is not.
15. **Enter twice** (gave FL76): Change password and the chat request cards were only read. A form is safe when its submit button is inside it and disabled while it saves.
16. **Big components read again**: NodesPage, NodeSettingsCard, Transcript and RunLive were not read a second time; of ContainersPanel, RunsPage, RunPage and LanesTab a part.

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
| SI13 | VM-2604 | P3 | Project > Runs, simple mode | 1280 | light | simple | Runs list in simple mode: a sort by a column that simple mode hides (Cost, Tokens, Node, Model) stays active without any sign, so the runs stand in an order nobody can explain | `01MAFM2V2RQN9ZF5PDK7JMQZ43` |
| SI14 | VM-2606 | P3 | Project > Board (Kanban), cards in To do | 1280 | light, dark | simple | Board, simple mode: a card says 'waits for 1' although the task it depends on is already done | `01MAFMVAW21971HRQ0W5NV2RH9`, `01MAFMVB3QHET2ZSMAZRJQ9AGB` |
| SI15 | VM-2729 | P3 | Settings > Notifications, 'What notifies, where' (/settings?section=n… | 1280, 390 | light, dark | simple | Settings > Notifications in simple mode: a ticked event under 'More events' jumps up out of sight at once, and an unticked one disappears into the closed 'More events'; the next tap hits another event | `01MAG745001C4Q8FD3K5ZHZGD5`, `01MAG74553QY4F9NWF9DR7VG6X`, `01MAG745A1C88HBHGRT1EWBNGR` |
| CO1 | VM-2514 | P3 | Integrations > Git > Add integration (/integrations/git) | 1280, 390 | light | expert | Integrations > Git > Add integration: the name the dialog suggests for Gitea ('gitea') is always refused, after the form is filled in | `01MAFERBG3H7JRTC3H511CFFVS`, `01MAFERBKXFC44HJ9JWS33STBB` |
| CO2 | VM-2515 | P3 | Integrations > Git (/integrations/git) | 1280, 390 | light, dark | expert | Integrations > Git: a provider added with 'Add integration' does not appear until the page is reloaded, and the failed-test dialog sends the owner to a card that does not exist | `01MAFERD4N1SHGN9YC9BD2RW29`, `01MAFERD8JVV1SCE6GD18XRMS9` |
| CO3 | VM-2516 | P2 | Integrations > Git > Git providers (/integrations/git) | 1280, 390 | light, dark | expert | Integrations > Git: a provider whose token cannot push or merge is shown as green 'reachable', also after Test, while the inbox says it lacks a scope | `01MAFEREAT27MF3DP3A0GEEH08` |
| CO4 | VM-2586 | P2 | Integrations > MCP > a server (/integrations/mcp) | 1280 | light | expert | MCP server drawer: saving any edit rewrites what the form cannot show: an argument with a line break is split into several, and a binary install loses its checksums, so its Save is refused | `01MAFH52ZEYMVRN4F36ZHZNM12`, `01MAFH533C9MQQS8GSCS2S5JDX` |
| CO5 | VM-2587 | P3 | Integrations > MCP > a server or Add server (/integrations/mcp) | 1280 | light | expert | MCP server drawer: a secret typed under 'Add a secret variable' but not added with its own button is dropped by Save without a word | `01MAFH54TTH7AYJZETHH3BW6HR` |
| CO6 | VM-2599 | P3 | Project > Settings > MCP (/projects/<slug>/settings?section=mcp) | 1280 | light | expert | Project settings > MCP: of two switches clicked quickly one after the other only the first is saved, the second is refused with a version conflict and jumps back | `01MAFJSF2V103VTFBSA4690AAR` |
| CO7 | VM-2630 | P3 | Integrations > Notifications > Add (/integrations/notifications) | 1280, 390 | light, dark | expert | Add a notification channel, ntfy: a wrong topic is refused with a raw pattern, an empty one with 'Settings.topic is not set'; the form marks nothing | `01MAFRJN7T4Q5QR4Y6A5R250AG`, `01MAFRJNBPC76KNE46V7XS2WS4` |
| CO8 | VM-2676 | P3 | Integrations > Notifications > Add | 1280, 390 | light, dark | expert | Notification channel saved with 'Add anyway': the promised step 'After Add you pick the events it gets' never comes, so the channel gets nothing | `01MAFYK3ANH1NG3P8FRSPG2ZX9`, `01MAFYK3EGSEKZJ8WGNPWYXJQH`, `01MAFYK3JC1C3WPNT0EYN66E8E` |
| CO9 | VM-2688 | P3 | Integrations > any tab (tried on Registry), card and Remove dialog | 1280, 390 | light, dark | expert | Integrations: with more than 50 projects a card says 'Used by -' and Remove says 'No project uses it' for an integration that a later project uses | `01MAFZ82D1R3B8BB53K4MYSE56`, `01MAFZ82J1JV6B5NRK5Z20RTDW`, `01MAFZ82P6VWYNF2H249NKM16W` |
| CO10 | VM-2703 | P2 | Integrations > Deploy (/integrations/deploy), Add and Test; Needs me,… | 1280, 390 | light, dark | expert | Integrations > Deploy: no deploy target can pass its test ('No adapter for provider portainer ... yet'), so a working target stands as 'failing' with a health alert that cannot be cleared | `01MAG1GECERWZCWC9GGRPV29XP`, `01MAG1GF70PBNQDS86VTCAQATX`, `01MAG1GFAW1RFPFSTT70EB49GJ` |
| CO11 | VM-2700 | P3 | Integrations > Trackers (/integrations/trackers) | 1280, 390 | light, dark | expert | Integrations > Trackers: a Jira tracker without a project key tests as 'Works' and shows green 'ok', although it can read no issue; the card does not say why its capability pills are yellow | `01MAG1GFK0E4MAYFDWSCKQBBRC`, `01MAG1GFPXG81K91EG4GNSH055`, `01MAG1GFTPG6XG30J2H9GXZ18F` |
| CO12 | VM-2726 | P3 | Integrations > MCP > a server (/integrations/mcp) | 1280, 390 | light, dark | expert | MCP server > Install on nodes: the button says 'Install queued' for ever, also when the job failed at once; with no node connected it is offered although it can only fail | `01MAG6NFNQ77R9NVN581JYT9JR`, `01MAG6NFV7KHP1XSFK8W343EG4` |
| RE1 | VM-2552 | P2 | Projects > New project (/projects?new=1), Existing repository | 1280 | light | expert | New project, existing repository: Cancel or Escape while 'Testing access…' runs does not stop it; the project is created anyway, and an edited URL is created without a test | `01MAFFYHBSXSWVENJAGBTH3WJY`, `01MAFFYHFKZ2VV1597EEPX12H5`, `01MAFFYHKESDH87JF875RH3F2Y` |
| RE2 | VM-2553 | P3 | Projects > New project (/projects?new=1), Existing repository | 1280 | light | expert | New project, existing repository: with a used name the hint only says 'The repository will be attached to this project', then a second project of that name is created as shop-2 | `01MAFFYJJJPRWRN2YMBTBEST83` |
| RE3 | VM-2554 | P3 | Project settings > Repos & Git > Add repo, Credential (and every othe… | 1280 | light | expert | Secret fields, 'Use existing secret': when the vault list cannot be loaded the picker says 'The vault is empty: paste the value instead.' | `01MAFFYKKAPNDR9FJCWXCZE7S6` |
| RE4 | VM-2555 | P3 | Project settings > Repos & Git > Edit repo | 1280, 390 | light, dark | expert | Edit repo: emptying the merge target, default branch, path or remote is dropped without a word; Save closes the dialog and runs keep merging into the old branch | `01MAFFYMJ361GEXHMHDCVRS1CA`, `01MAFFYMNTT6HGXB99S9VYEM41`, `01MAFFYMSN6WFYV5D69VWE76RV` |
| RE5 | VM-2556 | P3 | Project settings > Repos & Git > Add repo / Edit repo, SSH key | 1280 | light, dark | expert | Add or edit repo, SSH key: after Generate and 'Remove key' the dialog still shows the generated public key to add on the remote, but the repo is saved without a key | `01MAFFYPFN4FPRF5H0G8W618FA`, `01MAFFYPKJ9H39VFDTXR8K41WW` |
| RE6 | VM-2563 | P3 | Project settings > Repos & Git > Edit repo, Credential (the mirror di… | 1280 | dark | expert | Edit repo: a secret picked under 'Use existing secret' stays chosen back in 'Paste value', where the text says 'Leave empty to keep the stored value'; Save swaps the credential | `01MAFFYQJHN09E0001PRVG35QR` |
| RE7 | VM-2557 | P3 | Project settings > Repos & Git > webhooks | 1280, 390 | light, dark | expert | Install webhooks: when every hook was refused the result ends with 'This git server sends no test delivery: the integration card shows the next real delivery', though nothing was installed | `01MAFFYRAZR2EX9JJ9Q3788C9Q`, `01MAFFYREXFDECSXYZDZNGD54R` |
| RE8 | VM-2558 | P2 | Project settings > Secrets, Settings > Secrets | 1280, 390 | light, dark | expert | Secrets: deleting a secret that is scoped to projects says 'Nothing uses this secret' and asks for no tick; from one project's Secrets page it is also gone for the other projects | `01MAFFYSDRS5RCKG3M043CBGQC`, `01MAFFYSHJKPJ90B0SWVBAWP0W` |
| RE9 | VM-2564 | P3 | Settings > Secrets | 1280, 390 | light, dark | expert | Settings > Secrets: a project's webhook signing secret (VIBEM_WEBHOOK_…) looks like an own one; Delete says 'Nothing uses this secret', then every webhook of the project answers 404 | `01MAFFYVRN66HSP20XS1JEG41V`, `01MAFFYVWHXKV70W786Z6JD8GB` |
| RE10 | VM-2559 | P3 | Project header banner, Project settings > Secrets | 1280 | light | expert | Project header: 'Runs are held: 1 secret is missing' stays after the secret was added under Settings > Secrets, and does not appear after a used secret is deleted, until the page is reloaded | `01MAFFYWN4TMPN843AT2PQX9FV`, `01MAFFYWSDDM460TCJ04T8KQ4G` |
| RE11 | VM-2565 | P3 | Settings > Secrets > Add secret | 1280 | light | expert | Settings > Secrets > Add secret with a name that exists: Scope shows 'By name only' although the stored secret belongs to a project; adding a project silently takes it away from the old one | `01MAFFYXWDJD9G7FV7GZQRE2AC` |
| RE12 | VM-2560 | P3 | Integrations > Trackers (/integrations/trackers), any card with a role | 1280, 390 | light, dark | expert | Integrations, Remove on a card in use: the dialog says 'their roles fall back to the default', but Remove is always refused with 'change those roles first' | `01MAFFYYN37GT813ZHTDCPJXMT`, `01MAFFYYRTHTG2796Z2EJ3DZQ1` |
| RE13 | VM-2561 | P3 | Integrations > Trackers (/integrations/trackers), every integration c… | 1280, 390 | light, dark | expert | Integrations: after a failed Test on a card is fixed with Edit, the card shows green 'ok' and 'Last test ok' and still the old red error, until the page is left | `01MAFFYZQ44AR3S7WTJ98MK2ZA`, `01MAFFYZTX0J1V0M8G5VJFJ5CY` |
| RE14 | VM-2562 | P3 | Integrations > Deploy (/integrations/deploy) | 1280, 390 | light, dark | expert | Integrations > Deploy: a target that a pipeline deploys to shows 'Used by -', and Remove says 'No project uses it' and removes it; the pipeline keeps the dead name | `01MAFFZ1FQT7YQBKWCYRYBZ9BT`, `01MAFFZ1KJG01ZQ7W9XR8CQZJH` |
| RE15 | VM-2605 | P3 | Integrations > Git > card of a GitHub integration with an own address… | 1280 | light | expert | Integrations: editing the address of a GitHub integration: as soon as the URL field is empty it disappears, so a new address cannot be typed | `01MAFM2W68N7R4S6B6NS6JCJB5` |
| RE16 | VM-2624 | P3 | Project settings > Repos & Git > Add repo | 1280, 390 | light, dark | expert | Add repo: a token pasted for an https address stays hidden in the form when the address becomes ssh, and Add is then refused with 'Not an SSH private key' although no key is shown | `01MAFPTJ6GHD35JR5EF3JBEGV9`, `01MAFPTJAC3438T1NZ2PVSJ82X` |
| RE17 | VM-2625 | P3 | Project settings > Repos & Git, SSH deploy key | 1280, 390 | light, dark | expert | Repos & Git: after a page load the SSH deploy key of a project with an ssh repo is folded behind 'Show key', although it is meant to be open there | `01MAFPTKAEG2D5T97ZS96ZCR0H` |
| RE18 | VM-2644 | P3 | Project settings > Repos & Git > Details of a repo > Mirrors (/projec… | 1280, 390 | light, dark | expert | Mirrors > Push now: the green 'Push of main to backup queued.' stays for good, also next to 'last push: failed' | `01MAFT1WFET1TH1C3N567V57SR`, `01MAFT1WK9TDJFKW8FWEP80HGB` |
| RE19 | VM-2689 | P3 | Project settings > Repos & Git > repo details > Mirrors > Push now | 1280, 390 | light, dark | expert | Mirrors > Push now: for a one-way mirror the dialog promises a push 'without force', although a mirror branch that differs is overwritten | `01MAG03F8YD7XCKP8Z37XK42D1`, `01MAG03FCRCRQCH3AA1YJ09J4V` |
| RE20 | VM-2696 | P3 | Project settings > Repos & Git: Mirrors, Pull requests and issues | 1280, 390 | light, dark | expert | Repos & Git says 'never pushed' about a mirror that was pushed, and 'No open pull request' although one is open, once 100 newer entries exist | `01MAG083GARH2Y0A6BQAFSXWND`, `01MAG083M6QY9AES79V1EKNYP3`, `01MAG083R09WY35AXEJDVR5Q4A` |
| NO1 | VM-2568 | P2 | Node page > Settings (/nodes/<id>/settings), Nodes > Add node (/nodes… | 1280 | light | both | Nodes, node page and AI accounts: when one background refresh fails, the whole page is replaced by an error and unsaved settings, a new join command or a half-filled account form are lost | `01MAFG0D14FXF4KTSC9D58QRTK`, `01MAFG0D5540ZHK4W2R5KSNZES`, `01MAFG0D8ZDA4JCGRXWKMPGX5N` |
| NO2 | VM-2569 (with NO8, NO11) | P3 | Nodes > Add node > Manual (/nodes) | 1280 | light | both | Add node and join tokens: 'Joined' appears though no machine joined, the one-time command vanishes when the method changes, and a failed Revoke shows its error for the next token | `01MAFG0DX5T117Y79CV7THCHYB`, `01MAFG0E0YRHKB6DV05WKTRDMC`, `01MAFG0E4QPZZFHJT9W8QWM0Y3` |
| NO3 | VM-2570 | P2 | Node page > System > Node update > Update anyway (/nodes/<id>/system) | 1280, 390 | light, dark | both | Node > Update anyway: the dialog says 'the update waits for it to end' about the active run while Force is already ticked, so the update does not wait and the run is lost | `01MAFG0EQ0Q0GCA010M5PYBCM2`, `01MAFG0ETSHY9WWWZT82H42NBS` |
| NO4 | VM-2571 (with NO7) | P2 | Integrations > AI > Edit <account> (/integrations/ai) | 1280, 390 | light, dark | both | AI accounts: while a run uses an account, Edit fails with 'Stale version' on every Save, and its on/off switch does nothing without a message, so the account keeps getting runs | `01MAFG0FDA76E9JNFFAJPSQRAR`, `01MAFG0FH4VN0K52ESGFNQWZ3Z` |
| NO5 | VM-2572 | P3 | Integrations > AI > Account (/integrations/ai) | 1280 | light | both | Add a provider account: after a refused API key, Back and another method keep that key and the refusal, so the button already says 'Add anyway' and stores it unchecked for the wrong provider | `01MAFG0G2VPPJ73NCK2K6YTB5M` |
| NO6 | VM-2573 | P3 | Integrations > AI > Replace token / Re-login (/integrations/ai) | 1280 | light | both | AI accounts > Replace token: after saving, the dialog is titled '<name> added' as if a second account had been created | `01MAFG0GK9Q25RF3YQDF60RZKS` |
| NO7 | VM-2571 (with NO4) | P2 | Integrations > AI, on/off switch (/integrations/ai) | 1280 | light | both | AI accounts: switching an account off while a run uses it does nothing and says nothing: the switch stays on and the account keeps getting runs | `01MAFG0FH4VN0K52ESGFNQWZ3Z` |
| NO8 | VM-2569 (with NO2) | P3 | Nodes > Add node (/nodes) | 1280 | light | both | Add node: a created join command disappears when the method changes, also by itself: as soon as an AI account becomes usable the dialog jumps from Manual to Autonomous | `01MAFG0E0YRHKB6DV05WKTRDMC` |
| NO10 | VM-2574 | P3 | Node page > Logs (/nodes/<id>/logs) | 1280 | light | both | Node > Logs: reading older lines is not possible while the node logs: every new line throws the view back to the end | `01MAFG0HV1E4K36H228EYY140S`, `01MAFG0HYVJN1D6DY7W92JPM05` |
| NO11 | VM-2569 (with NO2) | P3 | Nodes > Join tokens (/nodes) | 1280 | light | both | Nodes > Join tokens: after a failed Revoke the dialog of the next token already shows 'Token not found.', and the token that is gone stays in the list | `01MAFG0E4QPZZFHJT9W8QWM0Y3` |
| NO12 | VM-2594 | P3 | Nodes > a node > Resources, Settings (/nodes/<name>/resources, /nodes… | 1280 | light | expert | Node page: unsaved edits on Resources and Settings are lost without a warning when another tab of the node is opened | `01MAFHB0W2EZMA8WQSKKPCCNVH`, `01MAFHB0ZYY5RJEGBJA3BRQNF0`, `01MAFHB13YXYW2EJQ7H0D4X3KA` |
| NO13 | VM-2607 | P3 | Node page > Settings, Edit dialogs | 1280 | light | expert | Node > Settings: the error of a refused save is shown again in the dialog of the next, unrelated setting | `01MAFMVBB9CDJSDJFKPKNA5V7B` |
| NO14 | VM-2626 | P3 | Integrations > AI > Logins per node > Log in (/integrations/ai) | 1280, 390 | light, dark | expert | AI accounts: when the browser's clock is ahead of the master's, 'Log in on <node>' keeps saying 'Waiting for you to confirm' after the login succeeded, and later 'The code expired' | `01MAFPWYSD0ZY9YVB00ZSE8AMH`, `01MAFPWYX9ZNHWMRCF739YVYYV`, `01MAFPWZ148BSBH88AQP1FE43V` |
| NO15 | VM-2633 | P2 | Node page > Devices & GPUs > Edit (/nodes/<name>/devices) | 1280, 390 | light, dark | expert | Node > Devices > Edit: saving a new label gives back access that was withdrawn meanwhile: Expose, the projects and Protect are written as they were when the dialog was opened | `01MAFS96PMZ4AABZ4M4JT3ME11`, `01MAFS96TQXZNA5BDQ3H94QWK4` |
| NO16 | VM-2634 | P3 | Node page > Logs (/nodes/<name>/logs) | 1280, 390 | light, dark | expert | Node > Logs: the red note 'The live follow ended: the node disconnected.' stays after Live is switched off | `01MAFS98F1VRN16SC2A6FS0C8P`, `01MAFS98JSDCN2P7E3PW21240W` |
| NO17 | VM-2640 | P3 | Project > Workbench > Containers > Logs (/projects/<slug>/workbench/c… | 1280, 390 | light, dark | expert | Containers > Logs > Follow: reading older lines is not possible, every new line throws the view to the end; when the container stops, Follow stays on without a word | `01MAFSMP12QK5CM775WNGYGE2G`, `01MAFSMP4V1D9V0R289MZY9026` |
| NO18 | VM-2641 | P3 | Project > Workbench > Containers > Clean up… (/projects/<slug>/workbe… | 1280, 390 | light, dark | expert | Containers > Clean up: after 'Nothing to clean up.' the options stay locked, so trying volumes or another age needs Cancel and a new dialog | `01MAFSMPPM4QNG7WYBHAS5Y8XA`, `01MAFSMPTCS8W6EYQZKTE617AD` |
| NO19 | VM-2711 | P2 | Dashboard, Needs me, run page, node page > Tools | 1280, 390 | light, dark | both | Linux machine without Docker (documented native install, host runtime): claude, codex and all other tools are installed only through Docker, so every run fails with 'installing claude failed' | `01MAG2JFKMGF04BTK5TTNC1X1W`, `01MAG2JFQFQYB1WZQ4SZZ7SYPS`, `01MAG2JFVMRN2GMGC5DPP6QM7A` |
| NO20 | VM-2719 | P2 | Nodes > Machines being added > Remove | 1280, 390 | light, dark | expert | Nodes, 'Machines being added': removing the only machine closes the result at once, so failed rollbacks and 'The probe could not be uninstalled: remove vibem-probe.service by hand' are never seen | `01MAG58EVJ9JMHCGHEXDEPQDV8`, `01MAG58EZXHKV1VY9ZSPZZKXYE`, `01MAG58F3K2YNH1478G7604NN3` |
| LI1 | VM-2517 | P2 | Board > Lanes (/projects/sync-music/board?view=lanes) | 1280, 390 | light | expert | Board > Lanes: the link to a lane's run ('dev - running 33 min') opens 'Page not found', because /runs/<id> is not a route | `01MAFERF8AHXE642TV5ZQHAAEB`, `01MAFERFC3670W6W14XGWDJBY3`, `01MAFERFFSCSCPJ8XX69KKY9R8` |
| LI2 | VM-2518 | P3 | Settings > About (/settings/about), target /settings?setting=history.… | 1280, 390 | light | expert | Settings > About: the link 'history.retention_days' in the database table opens Settings with 'There is no setting history.retention_days - it may have been renamed or removed' | `01MAFERGH4H662NBXCEB8SJFDA`, `01MAFERGMZF18NW18MC9SHMZHT` |
| LI3 | VM-2519 | P3 | Project settings > General (/projects/shop/settings?section=general) | 1280 | light | expert | Project settings > General: the 'Overridden here' link 'integrations.roles.repo_host = Built-in' seems to do nothing, its explanation appears below the visible page | `01MAFERJ6ZSVS1TYPGXDSY08HD` |
| ER1 | VM-2541 | P2 | Settings > Skills (/settings/skills), target /activity/history?entity… | 1280, 390 | light, dark | expert | Settings > Skills: 'Version history' of a skill opens the history of the global config, with a 'Revert to v2' button that reverts global settings, not the skill | `01MAFFX4YP8X0T90DYESQYG9BC`, `01MAFFX52WMHRNX614G61BZ1B9` |
| ER2 | VM-2542 | P2 | Search (/search) | 1280, 390 | light, dark | expert | Search page: a space typed before a short pause disappears, so 'checkout ' + 'vat' becomes 'checkoutvat' and finds nothing | `01MAFFX6614ZKC3P76R3PCWK99`, `01MAFFX6BCG6ANNJW6CD8SFS3F` |
| ER3 | VM-2543 | P2 | History (/activity/history), card 'Undo by actor / time range' | 1280 | light | expert | History > Undo by actor: changes made after the preview are undone too, so a task created meanwhile is deleted although the preview never showed it | `01MAFFX79X3WZFZ34ASBADV2RT`, `01MAFFX7DRGVJN41CA4J5DZ16X` |
| ER4 | VM-2544 | P3 | History (/activity/history?entity=project&project=<slug>) | 1280 | light | expert | History: a link to the settings history of a project in the trash (or an unknown one) silently shows another project's history with its Revert button | `01MAFFX8BJ5NVJC9CJNG2X9EN1` |
| ER5 | VM-2545 | P3 | Activity (/activity) | 1280 | light | expert | Activity: type, project, actor and time filters are lost on reload and when coming Back from an opened row | `01MAFFX9Y37HG1P4BQ400AZRFP` |
| ER6 | VM-2546 | P3 | Activity (/activity) | 1280, 1600 | light | expert | Activity: rows of deleted tasks, milestones and nodes keep a link that opens 'not found' (even 'SHO-3 deleted' has 'task ->'), and events of a project in the trash read 'global' | `01MAFFXAWYY5QM4KB0PD5EPFSF` |
| ER7 | VM-2547 | P3 | Activity (/activity) | 1280 | light | expert | Activity: when 'Load older' fails, the whole list is replaced by one error line without Retry, and it stays that way | `01MAFFXBV76E7GEFNK2M4YDEKK` |
| ER8 | VM-2548 | P3 | Jobs (/activity/jobs?job=<id>) | 1280, 390 | light, dark | expert | Jobs: a link to a job older than the newest 200 opens no drawer; the only sign is 'Job ... not found' far below the list, although the job exists | `01MAFFXCY01H2J4RFN3EPMA2FZ`, `01MAFFXD23B5PGK30B7R9NXQRY` |
| ER9 | VM-2537 (with WO9) | P3 | History (/activity/history), any entity with more than 100 versions | 1280 | light | expert | History: 'every version is kept', but only the newest 100 are listed without a way to older ones, and the oldest listed shows all its fields as newly added | `01MAFG1JYDCCHHYDYFD7NT1VQQ` |
| ER10 | VM-2549 | P3 | Usage (/usage?range=custom), fields From and To | 1280 | light | expert | Usage > Custom: a date cannot be typed by keyboard, every digit resets the field, so 11/05/2026 becomes 02/06/2026 and months 10 to 12 or two-digit days cannot be entered | `01MAFFXFCKYKX90MWPYW541WFF` |
| ER11 | VM-2550 | P2 | Board > Lanes (/projects/shop/board?view=lanes), Pipelines (/pipeline… | 1280 | light | expert | Pages marked 'live' miss changes made elsewhere: Board > Lanes, Pipelines, Secrets and Skills do not refresh on their events, a closed lane stays and a new pipeline does not appear | `01MAFFXGBCP8FZ84MQ52SMK8ND`, `01MAFFXGF20HGZZKHXN354JW9H` |
| ER12 | VM-2551 | P3 | Sidebar > Sign out (any page; seen on /projects/shop/controller) | 1280 | light | expert | Sign out: when the request fails, nothing is said, the user stays signed in and all unsent drafts on this device are deleted | `01MAFFXHD5A5MAQNMEQYR1AJHE` |
| ER13 | VM-2566 | P3 | Task page (/projects/<slug>/tasks/<ref>); any page address | 1280 | light | expert | Task page: an address with a percent sign (/projects/shop/tasks/100%25) breaks the whole project page with 'URI malformed'; a cut-off percent sequence in any address shows raw JSON | `01MAFFXJEFBYWGTG1DY9F1VM7K`, `01MAFFXJJ6QMH0P7RGNPGYT7CZ` |
| ER14 | VM-2575 | P2 | Pipelines > a pipeline; Board, Run page, Jobs, History, Workbench > C… | 1280 | light | expert | One failed background refresh replaces the pipeline editor by 'Pipeline not found' and drops unsaved edits; Board, run page, Jobs, History and Containers lose their content too | `01MAFGK2B9RPRG6W5YQJNJ9ZZQ`, `01MAFGK2G0SKW3XCNDAAKE7NT4`, `01MAFGK2P1324GTK28D5PXM4B0` |
| ER15 | VM-2612 | P3 | Runs, Activity, Usage, Search (every page that opens another page) | 1280, 390 | light | expert | Browser Back to a long list always lands at its top: the scroll position is lost on every page | `01MAFNCR7WZT8DYDXHJQTFP0SF`, `01MAFNCRBSXD9MNMRDNTEQ3TQM` |
| ER16 | VM-2627 | P3 | Share to VibeMachine (/share) | 1280, 390 | light, dark | any | Share page: when the project list cannot be loaded it says 'Loading projects...' for good, the button stays disabled and nothing names the error | `01MAFQ0DM579NGHQK4WCHYNH97`, `01MAFQ0DQX15W73S0GHMFSNJNE` |
| ER17 | VM-2628 | P3 | Board > Lanes, Project settings > Integrations, Settings > Automation… | 1280, 390 | light, dark | expert | One failed read of a page is shown as a fact, without an error: 'lanes off (owner-set)', 'No notify integration is available', rules 'not triggered', 'Start provisioning' (5 places) | `01MAFR5A2AHAKVWF6JR0WR18YE`, `01MAFR5A6GBYD94QZ0XXB4GKJ7`, `01MAFR5ABBQ3DN6DH7HCJRF0WT` |
| ER18 | VM-2645 | P3 | Activity > History, card Undo by actor / time range (/activity/histor… | 1280, 390 | light, dark | expert | History > Undo by actor: the actor list holds only who is in the newest 200 events, so on a busy master a run of an hour ago cannot be chosen, whatever the range says | `01MAFT1X5ARRTVQ8H956EDDFEA`, `01MAFT1X91YV5Z4ZGNJJ9RHE9M` |
| ER19 | VM-2681 | P3 | Every page, when it is opened offline (the installed app on a phone) | 1280, 390 | light, dark | expert | App opened without a connection: 'Cannot reach the master' stays after the connection is back, until Retry is pressed or the tab is left | `01MAFYV12HQSAX8G6FMMFXF2VN`, `01MAFYV16QFJ9KT521H03ADMM9` |
| ER20 | VM-2722 | P3 | Run page, tab Live; dashboard card of a running run | 1280, 390 | light, dark | expert | Run page > Live: after one failed request the live numbers (CPU, RAM, processes) stand still for the rest of the run and the page keeps saying 'The master is not reachable', although it answers again | `01MAG5KE171PYBQGNZPJYDC584`, `01MAG5KE5J1CBMPDCSQTDNX0M7`, `01MAG5KE9EEP9DAZGRA778XKB8` |
| ER21 | VM-2728 | P3 | Every page (seen on the board) | 1280, 390 | light, dark | expert | Live updates can stop without a sign: when the connection to the master goes silent without being closed (laptop wakes from sleep, VPN or NAT change), the page goes on saying 'live' and stands still | `01MAG6Z1BJGB01G0S9BMNCRWE9`, `01MAG6Z1GMM40A7SP4T3G2VCJ5` |
| SE1 | VM-2530 | P2 | Settings > General > Advanced (/settings?advanced=1) and project Sett… | 1280, 390 | light | expert | Settings: changing a '(default)' row also overwrites the exceptions listed under it, although the page shows them unchanged until Save (a project loses 'test runs: no network') | `01MAFERK8GYXHGX9R2ZHBYS168`, `01MAFERKC9JB3J9QAP4H0TNPYP`, `01MAFERKG6JT5SA4DM4A756E6V` |
| SE2 | VM-2520 | P3 | Settings > General > Advanced > Schedule > Inbox (/settings?advanced=… | 1280, 390 | light | expert | Settings: 'Auto-resolve default (urgent)' shows 0 min although the value is 'never', and no default row of the auto-resolve times can be set to 'never' | `01MAFERKQV8EC5GSTX5Y9Z58DW`, `01MAFERKVMSFMAPW20BK3VVGJ1` |
| SE3 | VM-2521 | P3 | Settings > General > Advanced > Schedule > Work windows (/settings?se… | 1280 | light, dark | expert | Settings > Work windows: typing a time loses the focus after the first number, so '05:30 PM' becomes 05:00 PM and the rest of the typing goes nowhere | `01MAFERMSKQD2P4RCFGWSVVWB6` |
| SE4 | VM-2522 | P2 | Settings > General > Advanced (/settings?advanced=1), number and dura… | 1280 | light | expert | Settings: a number field emptied with Backspace keeps its first digit staged, so Save stores that digit: 'keep task history 90 days' becomes 9 days | `01MAFERNPFDTGCYX4BSJD8MAAJ`, `01MAFERNT9D7AGCN81Y9RV09NS` |
| SE5 | VM-2523 | P3 | Settings > General > Advanced (/settings?advanced=1), rows network.de… | 1280 | light | expert | Settings: after Reset on a '(default)' row the row shows an empty dropdown or '0' until it is saved, instead of the value it goes back to | `01MAFERQDXAXPCKJQH8K7GXSWT`, `01MAFERQJ2CDZNH91M65PP1RNX` |
| SE6 | VM-2588 | P2 | Settings > Permissions, Rules (/settings/permissions, /settings/rules… | 1280 | light | expert | Settings > Permissions and Rules: unsaved changes are lost without a warning when another section or page is opened | `01MAFH55X3H9BYCDCZPE6BQGHB`, `01MAFH560X5N0KMMXE81JACMY7`, `01MAFH564NCSD5GKS745BYB8R9` |
| SE7 | VM-2589 | P2 | Settings > Prompt builder, Skills (/settings/prompts, /settings/skill… | 1280 | light | expert | Prompt builder and skill editor: unsaved edits vanish when any setting or the skill is changed elsewhere, for example by a controller | `01MAFH5748K4FKA14QZ2FYNMXZ`, `01MAFH5780Q5MF9BGENGXTKMB2` |
| SE8 | VM-2591 | P2 | Project settings > Tools (/projects/<slug>/settings?section=tools) | 1280 | light | expert | Project settings > Tools: with an unsaved tool change, a tool added meanwhile (an approved agent request, the package search) is removed again by Save | `01MAFH58AK06V7TTY7CRK48521`, `01MAFH58EHYHT7ZG9H66N19MFS`, `01MAFH58JDRFG4C7Z10ZTAVGKA` |
| SE9 | VM-2592 | P3 | Settings > Preview DNS (/settings/preview) | 1280 | light | expert | Settings > Preview DNS: with an invalid name in 'Own wildcard domain' Save stays enabled and stores an earlier part of the text | `01MAFH59VP5ZCYQ3C86RF6DRT2`, `01MAFH59ZF4JF7PSWDCSX9Z97J` |
| SE10 | VM-2590 | P3 | Settings > API tokens (/settings/tokens) | 1280 | light | expert | Settings > API tokens: the token that is 'shown once' disappears when another section is opened or a second token is created, and a failed Revoke's error shows in the next token's dialog | `01MAFH5BEH645BPZGFEN8JAQDH`, `01MAFH5BJBBEBWFD1FVKEQK44G` |
| SE11 | VM-2595 | P3 | Settings > Search settings (/settings) | 1280, 390 | light | expert | Settings search: Open on 25 settings (Tool update policy, Gate webhooks, Permissions of ...) shows a page without them; Permissions, Templates, Updates and Diagnostics are not found as sections | `01MAFJ0R4V4HEYVSVWKRZ3PZZK`, `01MAFJ0R8MZGEN7ACQMC54KZH8` |
| SE12 | VM-2611 | P3 | Settings > a row that takes a vault secret (tried: Companion repo cre… | 1280 | light | expert | Settings, secret rows: 'Paste value' and then 'Use existing secret' clears the chosen secret, and Save removes it from the setting | `01MAFMVA959FGB366APCAQCK47` |
| SE13 | VM-2646 | P3 | Integrations > Registry > built-in registry (/integrations/registry) | 1280, 390 | light, dark | expert | Integrations > Registry: the built-in registry's address fields keep old values after a change elsewhere, and the second 'Save address' overwrites that change | `01MAFTRYSPQTP9RQD9TBD6J1SB`, `01MAFTRYXF9R2ACPC27V70GMKY` |
| SE14 | VM-2647 | P3 | Settings, every section with the save bar (tried: Updates & backups >… | 1280, 390 | light, dark | expert | Settings: leaving the page while a save still runs leaves the saved change as '1 unsaved change', and the next Save puts it back over a newer value | `01MAFTRZFQ8Q62P1K2J9ACG3B1`, `01MAFTS04KCQPX4MH7DFE5WP91` |
| SE15 | VM-2661 | P3 | Settings > General > Recent changes (/settings?section=general) | 1280, 390 | light, dark | expert | Settings > Recent changes: Revert never works for a key that contains a dot (a pin of a package such as python312Packages.requests) | `01MAFWCSD5664DXX6WAC7PGE3T`, `01MAFWCSJ9JC2RK9CYB0QQYWXV`, `01MAFWCSPN4YBC87K64EHB2Q9T` |
| SE16 | VM-2662 | P3 | Settings > Tools > Advanced (Nix) (/settings/tools?view=nix) | 1280 | light, dark | expert | Settings > Tools > Advanced (Nix), Update...: after the check was cancelled or cannot be read, the dialog says 'Comparing package versions' for ever | `01MAFX8BQ8K8FD7GQJW4CRCX6J` |
| SE17 | VM-2663 | P3 | Settings > Updates & backups (/settings/updates) | 1280, 390 | light, dark | expert | Settings > Updates & backups: after the number of kept backups is saved, the sentence above still names the old number until a reload | `01MAFX8D1S9PT3YHVJW2PHP5HH` |
| SE18 | VM-2671 | P3 | Project > Settings > Config as code (/projects/shop/settings?setting=… | 1280, 390 | light, dark | expert | Config as code: after 'Sync now' the panel keeps that answer: switched off and saved, it still says 'error' or 'in sync' and offers Sync now | `01MAFY2Z3AEFRN3MF44QF9GHJD`, `01MAFY2ZWK4XXV81X58WFPGWAN`, `01MAFY300P9SG6SMAWT679YVDK` |
| SE19 | VM-2672 | P3 | Settings > Diagnostics (/settings/diagnostics), node page > Self-test | 1280, 390 | light, dark | expert | Diagnostics and node page: opened while a self-test runs, the button says 'Running...' for ever and the new result never shows | `01MAFY315PNSVDYXV94TPXCKMB`, `01MAFY319F1M7WFCGT6SBYA6VA` |
| SE20 | VM-2677 | P3 | Projects > New > Import an archive | 1280, 390 | light, dark | expert | Import a project: a key prefix typed for one archive is used for the next one picked, and the error of a failed import stays below a check that passed | `01MAFYK4VYQ0GECRE50CNJ45GV`, `01MAFYK5BNAZAFTEJGZCXHRQ26`, `01MAFYK5H7DD2NBTHH446S5D8M` |
| SE21 | VM-2685 | P2 | Settings > Skills; Project > Automation > a pipeline; Settings > Prom… | 1280, 390 | light, dark | expert | Skill editor, pipeline editor and Prompt builder: unsaved changes are lost without a question when another skill, section or page is opened | `01MAFYZ1P31SXYWM27RKBZHJHW`, `01MAFYZ1SXTBTNFRYNE5PR047W`, `01MAFYZ1XPQ36RZPN20MN0B3NN` |
| SE22 | VM-2697 | P3 | Project header (Pause, Resume, Run now), Node > Tools, and the places… | 1280, 390 | light, dark | expert | Project header and node Tools: the red error of a refused action stays after another action worked, also on the other tabs of the project | `01MAG0FRPQCMME1RNMCBE0TRM2`, `01MAG0FRTGM92PGTETP4EE8STN`, `01MAG0FRYA61ATXAYEBGYA8BJK` |
| SE23 | VM-2709 | P3 | Settings > Tools, tool drawer, node page > Tools | 1280, 390 | light, dark | expert | Settings > Tools and the node's Tools tab: a tool or MCP server whose install failed is shown as 'installing' for ever, and 'Problems' counts 0 | `01MAG2HBR6W7587K7HK7XCEN2T`, `01MAG2HBW0XYVGFVWXQA7J689R`, `01MAG2HBZVRF0JV9QH7VZ51VC8` |
| SE24 | VM-2714 | P3 | Settings > General > Advanced, every list setting with its own Add bu… | 1280, 390 | light, dark | expert | Settings, list fields ('Add to Allowed hosts' ...): a typed entry that was not added with Enter or Add is dropped by Save without a word, though it still stands in the field | `01MAG458PG7JREAA3DFQNTRJN6`, `01MAG458T9KGEBDR61GXSVYN11`, `01MAG458Y4WVTM6HBNM4TD77VZ` |
| SE25 | VM-2724 | P3 | Settings > Secrets; every field that refers to a secret (MCP servers,… | 1280, 390 | light, dark | expert | With more than 200 secrets the later ones (by name) are missing in Settings > Secrets, count as 'missing from the vault', and 'Add secret' replaces such a secret's value without its warning | `01MAG5STN8BSB0XT94TV988SQ1`, `01MAG5STS8ZVMTEYYFDZ3BE8JN`, `01MAG5STXJPT0Q04SVB0ETN22Q` |
| WO1 | VM-2524 | P3 | Setup wizard, step 4 First task | 1280, 390 | light, dark | simple | Setup wizard: a page reload on the First task step loses the suggested task title and, without saying so, the project description the first task should carry | — |
| WO2 | VM-2525 | P3 | Setup wizard, steps 3 to 5 | 1280 | light | simple | Setup wizard: Skip marks a project or task that was already created as skipped | — |
| WO3 | VM-2526 | P3 | Projects (/projects) | 1280 | light | simple | Projects page: with an archived project the summary line says '5 projects' while the All chip next to it says 4 | `01MAFERTT44JHM51G906RP1CM2` |
| WO4 | VM-2532 | P3 | Board > + Task, Edit task (expert mode), field Paths | 1280 | light | expert | New task and Edit task: the Paths field shows a comma list as its example, but 'src/**, docs/*.md' is stored as one path that matches nothing | `01MAFFVXA64E22ZA5WJ6JW5PER`, `01MAFFVXE1EWYH1QJ59Q9EG9NB` |
| WO5 | VM-2533 | P3 | Task drawer, task page and Edit task | 1280, 390 | light | both | Task with a dependency in another project: the drawer shows it without a link, and Edit task shows its internal 26-character id instead of the key | `01MAFFVYD7TR8REB5PNVQ5KY1Y`, `01MAFFVYH500NQ2QBV7F44EK02` |
| WO6 | VM-2534 | P3 | Inbox, open card (/inbox?item=<id>) | 390 | light, dark | both | Inbox on the phone: an open card squeezes a long project name into a narrow column of six lines between the badges and the time | `01MAFFW041K1CE3E1JX89GZPNG`, `01MAFFW07Y99DK1E41VEPYRN62` |
| WO7 | VM-2535 | P3 | Board > Milestones, milestone drawer (/projects/<slug>/board?view=mil… | 1280 | light | expert | Milestone drawer: Escape in one of its dialogs (Edit, Pause after, Check acceptance, Delete) closes the drawer as well, not just the dialog | `01MAFFW161J273CFN70ZARYY44`, `01MAFFW1YSDRA0NTTH9PERAA7H` |
| WO8 | VM-2536 | P2 | Activity > Jobs, job drawer (/activity/jobs?job=<id>); the log of Nod… | 1280, 390 | light, dark | both | Jobs: the log of a long job shows only its first 500 lines, so the error at the end never appears, a running log freezes there, and Download log saves the same cut text | `01MAFFW2X19QFEV94N1497JQJD`, `01MAFFW30Y3WJTES5N9NVBQJ51` |
| WO9 | VM-2537 (with ER9) | P3 | Activity > History (/activity/history), Activity > Jobs (/activity/jo… | 1280, 390 | light | expert | History, Jobs and other lists stop at a fixed number of rows without a word: 'every version is kept', but versions older than the newest 100 cannot be seen or reverted | `01MAFFW4P80X7FHJZZB6ZJMH92`, `01MAFFW4T5GCXGMWT67EDR7PGK` |
| WO10 | VM-2538 | P3 | Board > Milestones, column Done by | 1280 | light | both | Milestones: the 'Done by' forecast shows dates without a year, so 'Jun 29 - Jan 16' ends before it starts, and a range over a full year can read as a few days | `01MAFFW5S64Q7B39J50YN4KSWT` |
| WO11 | VM-2539 | P3 | Board > Lanes > Settings (/projects/<slug>/board?view=lanes&lane_sett… | 1280 | light | expert | Lane settings: a misspelled or removed node in 'Preferred node' is saved without an error, and the lane then never starts a run ('node not found'), although the board shows it as ready | `01MAFFW6SK9S8HBXH185TD0VWC`, `01MAFFW6XE59CD3PBFDGM7GQY2` |
| WO12 | VM-2540 | P2 | Usage (/usage?range=7d, 30d) | 1280 | light | both | Usage: west of UTC (all of the Americas) the daily chart labels every day one day early, so today's cost stands under yesterday's date | `01MAFFW7VS53GEBA857HD73DZF`, `01MAFFW7ZS67AEP05TA5T68RRX` |
| WO13 | VM-2600 | P3 | Project page of a trashed project (old link, open tab, Recent) | 1280, 390 | light | any | A project in the trash opens as a normal project page: '+ Task' and the controller chat are offered, but nothing says it is in the trash or how to restore it | `01MAFKGAK0GKE22KHT8C8G0H2V`, `01MAFKGAPQ69FAS45FXKNKP9SQ`, `01MAFKGATGYQJEKS5335Y9X0C1` |
| WO14 | VM-2608 | P3 | Inbox, an opened system health card (Self-test failed, Node offline) | 1280 | dark | both | Inbox: a system health card ends with the raw machine marker '<!-- vibem-episode 1 2026-... -->' in its Context text | `01MAFMVBJZBYYAE3R0MW90GSTA`, `01MAFMVBTJ5H2SAT8JAPB4HSJB` |
| WO15 | VM-2609 | P3 | Phone: Board > task > More actions > Copy link; project page > Projec… | 390 | light | expert | Opened over plain HTTP on the LAN, 'Copy link' in the task and project menus does nothing and says nothing | `01MAFMVC20HYAP241QFDMT9V8W`, `01MAFMVC9J306AEN4G7SHY69SW` |
| WO16 | VM-2638 | P3 | Nodes > Update packages (/nodes), setup wizard, Integrations > Deploy… | 1280 | light, dark | expert | Texts that point to the wrong place or show internal task numbers: 'each node's Overview shows the result', 'Settings › Accounts', '(VM-1157)', '(VM-806)' | `01MAFSEDXMD5P7R417JTZANX15`, `01MAFSEE1M1RRC6BWJP9P7B20D`, `01MAFSEE5JN434JK3MEVWZ22TV` |
| WO17 | VM-2664 | P2 | Workbench > Browser (/projects/<slug>/workbench/browser) | 1280 | light, dark | expert | Workbench > Browser, Take control: pasting does nothing and a double click selects no word, so a password or a link cannot be pasted into the page | `01MAFX8HB6Z5E0XXM4R5C795YN`, `01MAFX8HF5AQ4TYTA2DMSWP3MD` |
| WO18 | VM-2665 | P3 | Workbench > Browser, URL field | 1280 | light, dark | expert | Workbench > Browser: an address that is being typed is replaced when the page in the browser moves on, and Enter would open the other address | `01MAFX8JBMBBAK124Z275X9C1A`, `01MAFX8K398DDA2734966812H5` |
| WO19 | VM-2666 | P3 | Workbench > Browser with two sessions | 1280 | light, dark | expert | Workbench > Browser: when 'Close browser' fails, the page switches to another session, and pressing the button again closes that one | `01MAFX8KWYMFFNZQ689BTXSZZE`, `01MAFX8M0VE9EAQDPWH4CHHMM9` |
| WO20 | VM-2667 | P3 | Workbench > Browser | 1280 | light, dark | expert | Workbench > Browser: after a lost connection it still says 'You are driving' with a dead 'Hand back', and after a failed first read there is no way to try again | `01MAFX8MXFEBP18CCP09EDV18R`, `01MAFX8N1AM34BCQHTPHTV634T`, `01MAFX8N53NHN3BNHYFPDAKA22` |
| WO21 | VM-2668 | P3 | Workbench > Terminal, New terminal (/projects/<slug>/workbench/termin… | 1280 | light, dark | expert | Workbench > Terminal: when the chosen run ends, the list shows 'Workspace · new branch' but 'Open terminal' stays disabled without a reason | `01MAFX8NYPWNVRPG1M8AB0YJN2` |
| WO22 | VM-2669 | P3 | Usage (/usage), Nodes | 1280 | light, dark | expert | Usage > Nodes: the run list under a chart closes as soon as the mouse leaves the chart, so its run, task and project links and Hide cannot be clicked | `01MAFX8PWM8191R9ABETTZVA7V`, `01MAFX8Q0DYK0YE371HZ4PTVBE` |
| WO23 | VM-2673 | P2 | Project > Workbench > Terminal (/projects/shop/workbench/terminal) | 1280, 390 | light, dark | expert | Workbench > Terminal: an open terminal drops its connection and reconnects every 15 seconds, so typed characters are lost and scrolling back jumps to the end | `01MAFY3225NWXY6D5B07KMJ8CD`, `01MAFY32656QPA5KYJ5SH429F6` |
| WO24 | VM-2690 | P3 | Setup wizard, steps First project and Ready check | 1280, 390 | light, dark | simple | Setup wizard: the red error of a refused project stays on the Ready check after Skip, below 'Start the first run' | `01MAG03GJJ6HDB32SQC49NT7N7`, `01MAG03GPAX1MDBYPJ72DQQG91` |
| WO25 | VM-2691 | P3 | Dashboard (/), first run card | 1280, 390 | light, dark | simple | Dashboard, 'Get to the first run': when the only task is in the backlog, the last step has no button and does not say what is missing | `01MAG03HQY8JEEPX52DSR81MGX`, `01MAG03HVP0K0K0CNJ1AS717SK` |
| WO26 | VM-2698 | P3 | Project > Workbench > Terminal | 1280, 390 | light, dark | expert | Workbench > Terminal: after 'Open terminal' the keyboard stays on the button: typed text goes nowhere and Enter opens a second terminal | `01MAG0FSGS3Y9DH4BVNCEZ9BPG`, `01MAG0FSMHQA4EAJ32VK91ZGHZ` |
| WO27 | VM-2699 | P3 | Project > Workbench > Terminal, key row | 390 | dark | expert | Workbench > Terminal on a phone: the Paste key runs every pasted line at once, while a normal paste waits for Enter | `01MAG0FTSNRT7NJGKK78KQN9ZQ`, `01MAG0FTXB53HV8D0C6Z7MECDD` |
| WO28 | VM-2701 | P2 | Usage (/usage) | 1280, 390 | light, dark | expert | Usage, 7 days (the default), 24 hours and 30 days: once a minute five cards fall back to 'Loading...' and the page loses half its height, so the reader can be thrown to another place | `01MAG1GGDA6ERXBG8GCT7MVG8S`, `01MAG1GGH5EKB5GX6AP9ZA27JQ`, `01MAG1GGN6JKMFXC4CBAPF83QD` |
| WO29 | VM-2704 | P3 | Needs me, Inbox, Activity > Jobs and History, Projects > Runs, run pa… | 1280, 390 | light, dark | expert | Relative times stand still while a page stays open: 'just now' and '7 min ago' remain until something on the page changes (Needs me, Inbox, Jobs, History, Runs, node page, Controller) | `01MAG1GHRGG0BMGFSJ7XQ3KW3F`, `01MAG1GHWEJVNXCCN7F5X7QP63`, `01MAG1GJ0NREK7PPTBSD6MDN39` |
| FL1 | VM-2576 | P2 | Project > Memory > Project state (/projects/<slug>/memory?entry=state) | 1280, 390 | light, dark | both | Memory > Project state: saving an edit silently overwrites what a run or the controller wrote to the state meanwhile | `01MAFGK3R2JZM3J4ZXTJKMY3EX`, `01MAFGK3VTYSHECBHM6AMDBCKD`, `01MAFGK3ZJEX77491H8PMJ699S` |
| FL2 | VM-2577 | P3 | Project > Automation > Schedules > Edit (/projects/<slug>/automation) | 1280 | light | expert | Schedules: editing a schedule in the UI silently removes the priority of the task it creates | `01MAFGK5MNBK1W9V7QR66F7SRE`, `01MAFGK5RE34H3DS5KC6JVZCQ1` |
| FL3 | VM-2578 | P3 | Project > Automation > Schedules > Edit | 1280 | light | expert | Schedules: an edit is refused with 'Stale version: expected 1, current is 2.' when the schedule fires while the dialog is open | `01MAFGK6QQXTB8AP8NEQBQ2WT0` |
| FL4 | VM-2579 | P2 | Project > Workbench > Files (/projects/<slug>/workbench) | 1280, 390 | light, dark | expert | Workbench > Files: 'Other ref...' in the source list does nothing, so no other branch, tag or commit can be opened | `01MAFGK7RY7ADGJ21GZ2PW2XAM`, `01MAFGK7WS1WWBSQC4NZVGEGKN` |
| FL5 | VM-2580 | P2 | Pipelines > a pipeline > Definition (/pipelines/<name>) | 1280, 390 | light, dark | expert | Pipeline editor: a condition or variable line it cannot read is dropped without a word, so a pipeline meant for one branch runs on every event | `01MAFGK8W77AYEB4B6Q0JKSQA4`, `01MAFGK90AF568NECG6ZR0RPKB` |
| FL6 | VM-2581 | P2 | Pipelines > a pipeline > Definition > YAML | 1280, 390 | light, dark | expert | Pipeline editor, YAML view: Discard leaves the edited text in place, and switching to the form puts the discarded edits back as unsaved changes | `01MAFGKAP6E9SX5H08JFCD2Y89`, `01MAFGKAT1P2TS8T918SVKY835`, `01MAFGKAXRZCZ4YT65T4JVXY1Q` |
| FL7 | VM-2582 | P3 | Pipelines > a pipeline > Definition | 1280 | light | expert | Pipeline editor: saving any change removes environment variables with an empty value (DEBUG=) from the steps | `01MAFGKBXCQDNSXT95K5DVSKWS` |
| FL8 | VM-2583 | P3 | Pipelines > a pipeline > Definition; Pipelines list | 1280 | light | expert | Pipelines: the editor says a switched-off pipeline can still be run by hand and offers Run, but the master refuses it | `01MAFGKCZAGKMVMSXXR0RAD004` |
| FL9 | VM-2584 | P3 | Inbox > Discuss (/inbox?discuss=<id>), task page > Notes (/projects/<… | 1280 | light | expert | Inbox discussion and task notes: text typed while the previous message is still being sent is erased when that send finishes | `01MAFGPTRJ07GA1TQ5WHXQNXSR`, `01MAFGPTWCWPGEF4WDGCD10VWV` |
| FL10 | VM-2585 | P2 | Memory > New, Automation > Runbook, Rule, Schedule, and every other f… | 1280 | light | both | A click beside a dialog or Escape throws away what was typed in it (memory entry, runbook, rule, schedule), without asking | `01MAFGPVZ1BG976NMTG6Q1QV2S`, `01MAFGPW2VGVTCMS52RCK7TKBP`, `01MAFGPW6H32T1M7S19CKFX5GC` |
| FL11 | VM-2593 | P2 | Projects > New > Workshop (/projects) | 1280 | light | expert | New workshop: when a later step fails (for example no node is ready), 'Open workshop' opens an empty chat and the typed request with its attachments is lost | `01MAFHB1XGPTTP32T88JT5XFRZ`, `01MAFHB21673HXT32YJFZE99AB`, `01MAFHB251A0CGFG4E4K1DFKGH` |
| FL12 | VM-2596 | P3 | Project > Automation > Pipelines > a pipeline (/projects/<slug>/autom… | 1280, 390 | light, dark | expert | Pipeline editor: after the pipeline was changed elsewhere, Save fails for good with 'Stale version: expected 2, current is 3.' and even Discard does not load the current version | `01MAFJ4236R13DWA82CXNR8GCQ` |
| FL13 | VM-2597 | P3 | Project > Automation > Pipelines > a pipeline; Settings > Permissions | 1280, 390 | light, dark | expert | Edits made while Save is still running are erased without a word: pipeline editor and Settings > Permissions | `01MAFJ42R0A4TGA8Y1WX606TTY`, `01MAFJ43HBY2Q1HACQS2Q15HXZ` |
| FL14 | VM-2598 | P2 | Board > Milestones, Board > Lanes (ordered lane), sidebar > Pinned (t… | 390, 1180 | light, dark | expert | Phones and tablets: reordering by touch never works for milestones, ordered lanes and pinned projects; the row lifts on a long press and drops back as soon as the finger moves | `01MAFJBMB00MNMYXG7H44JZY3Y`, `01MAFJBMEP09ZZRSVXNCC3HA6Y`, `01MAFJBMJF212ZD1N75RW07SQZ` |
| FL15 | VM-2601 | P2 | Workshop page, 'Promote to product...' (every tab; 1280 px button in … | 1280, 390 | light, dark | expert | Promoting a workshop to a product breaks the open project page: 'Something went wrong here - Cannot read properties of undefined (reading 'length')' | `01MAFKGBV1ETSZ78GJ9WGR13VK`, `01MAFKGBYXSY3N8RP7XBP1F061` |
| FL16 | VM-2602 | P3 | Board > Milestones, milestone row and drawer | 1280, 390 | light, dark | expert | Milestones: after 'Record failure' the milestone says 'Acceptance not checked yet', and the note typed for the failure is shown nowhere on it | `01MAFKGDN68BD4FM37YEQ556XJ`, `01MAFKGDRXT1BB8VZ4EYDGMFX9` |
| FL17 | VM-2603 | P2 | Project > Automation > Pipelines, editor (new pipeline, Triggers) | 1280 | light | expert | Pipeline editor: a new 'Task status' trigger is set to 'verified', a status ordinary tasks never get, so the pipeline never starts and nothing says why | `01MAFKWXFAYRQSB756J2YXQ8B5`, `01MAFKWXK6S024C1GRNVB4EECC` |
| FL18 | VM-2610 | P3 | Project > Memory, an entry that is not in the loaded list (for exampl… | 1280 | light | expert | Memory: deleting an entry that was opened by a link ends with a red 'Entry not found' instead of closing it | `01MAFMVCHAMHPXA2V2391TVPYH` |
| FL19 | VM-2613 | P3 | Project > Controller > Chats > New chat dialog (also behind Options..… | 1280 | light, dark | expert | New chat always preselects Claude and sends it, so with only a Codex account 'Start chat' is refused, although the same chat without a provider starts | `01MAFNCSF0JYM7QHDG3J0E97VQ`, `01MAFNCSJZD9A1WFSPMBMNHG3W` |
| FL20 | VM-2614 | P2 | Project > Board > Lanes > lane menu > Lane settings (?lane_settings=<… | 1280 | light, dark | expert | Lane settings: after the lane was changed elsewhere an untouched form offers Save, and Save silently puts the old name, paths, model and node back | `01MAFNQGM4M27M04NJ39WPCYFH` |
| FL21 | VM-2615 | P2 | Project > Memory > an entry > Edit | 1280 | dark | expert | Memory > Edit entry: when a run or controller changes the entry while the dialog is open, saving only a new tag also puts the old text back, without a conflict | `01MAFNRRXK4MV7GFW65CFZSXV5` |
| FL22 | VM-2616 | P3 | Settings > Automations > a rule > Edit; Project > Automation | 1280, 390 | light, dark | expert | Automation rule: saving any edit rewrites its conditions: a value with a comma becomes a list and the text "42" becomes a number, so the rule never fires again | `01MAFPEQ24R5KVX7S31Y0FRPZN`, `01MAFPEQ6GNAZPG94K0XW4KWVK` |
| FL23 | VM-2617 | P2 | Project > Automation > Pipelines > a pipeline > Definition: Condition… | 1280, 390 | light, dark | expert | Pipeline editor rewrites its text fields while you type: 2.05 becomes 25, 0042ab becomes 42ab, and a variable with several lines (a certificate) is cut to its first line | `01MAFPEQRNPFEK161R0CV5AB2K`, `01MAFPEQWHPAMGZ3GZR4MJNMTN`, `01MAFPER0G05KDWGN6W9VN45V9` |
| FL24 | VM-2619 | P3 | Project (workshop) > Chat, start box (/projects/<slug>, /projects/<sl… | 1280, 390 | light, dark | expert | Workshop start page: a text typed into the start box is lost when another tab of the project is opened, while every other chat box keeps its draft | `01MAFPMMMN8ZQ64JQSY8EMBTH7`, `01MAFPMMS08KC2ZYRK6RW37Q30` |
| FL25 | VM-2620 | P3 | Run page > Live > Limits... (/projects/<slug>/runs/<id>?tab=live) | 1280, 390 | light, dark | expert | Run page > Live limits: emptying the CPU or memory field and pressing Apply closes the dialog as if done, but the old limit stays | `01MAFPMNBMRQ2G7D41DPPCSKX6`, `01MAFPMP002SWT38RDAFRCMPHR`, `01MAFPMP45NHA5SBBHV7Q0CWC3` |
| FL26 | VM-2621 | P3 | Project > Automation, last line (/projects/<slug>/automation) | 1280, 390 | light, dark | expert | Automation: 'Execution log: N today' never counts more than 20 per rule, so a rule that ran 30 times today reads 20 | `01MAFPMPWB30YE82SZ7BC2D1D7`, `01MAFPMQ04H625GN7DK20DJ55Z` |
| FL27 | VM-2622 | P2 | Board > task drawer (/projects/<slug>/board?task=<KEY>), task page (/… | 1280, 390 | light, dark | expert | Task drawer and task page: an unsent note stays in the box when another task is opened from there, and 'Add note' then puts it on the wrong task, where notes cannot be edited or removed | `01MAFPRWWQSWVVD9WZ1SK8P1AP`, `01MAFPRX0JKDNMWSRAW4H6CQ6X`, `01MAFPRX4M51C6WW0EXWEPD3CC` |
| FL28 | VM-2629 | P3 | Pipelines > a pipeline > Definition > Triggers (/pipelines/<name>) | 1280, 390 | light, dark | expert | Pipeline with a webhook trigger: the page never shows the address to call, the pipeline id it needs or how to sign the request | `01MAFR8S2JFJ58TPJF5G0K679N`, `01MAFR8S6C9VRD4SSHAXQ48EQA` |
| FL29 | VM-2631 | P2 | Workshop chat (/projects/<slug>/chats/<id>), Project > Controller | 1280, 390 | light, dark | expert | Chat: a message that still waits is hidden once the session sleeps (only '1 queued' is left) and looks delivered once the session has ended, although the agent never got it | `01MAFRJNXA3BD2HR82NV58PV94`, `01MAFRJP156MARQ7QS533RVD58`, `01MAFRJP4ZQDVFM2ZKP23NZ88S` |
| FL30 | VM-2632 | P3 | Workshop chat (/projects/<slug>/chats/<id>), card Chats | 1280 | light, dark | expert | Workshop > Chat: the chat list keeps saying 'running' after the chat went to sleep, while the header of the same page says 'sleeping' | `01MAFRMGSW6AERYJP995NBZXS3` |
| FL31 | VM-2635 | P2 | Project > Controller (/projects/<slug>/controller); the same composer… | 1280, 390 | light, dark | expert | Chat: leaving the page while a larger file is still uploading drops the file without a word; the text stays and is then sent without it | `01MAFS99QC0565PHC504PMYVXC`, `01MAFS99V747YZK5Q9FGE368RZ` |
| FL32 | VM-2636 | P3 | Project > Controller and every composer with attachments | 1280, 390 | light, dark | expert | Chat: a file removed while it uploads keeps Send blocked with 'Preparing…' until the upload ends, and an error about the removed file may follow | `01MAFS9AVSH0C24SX69Q55S61R`, `01MAFS9AZK136R68RCJYZYYK58` |
| FL33 | VM-2637 | P2 | Run page > Steer and Take over (/projects/<slug>/runs/<id>), Project … | 1280, 390 | light, dark | expert | Leaving a chat or run page while a message is being sent brings the sent message back as unsent: the Steer text, and in the controller chat the attached file, which then goes out again | `01MAFSCWX17YSVWDTA7Q2XMWR6`, `01MAFSCX0YYMAT47BJH28TQFNH`, `01MAFSCX4ZG85H67X6HMG8YDQK` |
| FL34 | VM-2642 | P2 | Board > + Task, task > Edit (/projects/<slug>/board?new=1) | 1280, 1366 | light, dark | expert | New task and Edit task: scrolling the long form with its scrollbar closes it and throws away everything typed | `01MAFSVE3CBT214KGPNMRVYHPK`, `01MAFSVE7AB733583K4C9KZEAH`, `01MAFSVEBGDGAC108F29PEWB8Q` |
| FL35 | VM-2643 | P3 | Share to VibeMachine (/share) | 1280, 390 | light, dark | any | Share page: after 'SHO-3 was created, but its files were not attached' a corrected title or text is ignored: the next 'Create task draft' only attaches the file to the old task | `01MAFSY7ZPKPRN0DB735WJ5K7W`, `01MAFSY83NZTJ88EARMAQZ4PB6`, `01MAFSY87D5TZP5Z9C0298YS1Q` |
| FL36 | VM-2648 | P3 | Task page and drawer > Attachments (the same function names files in … | 1280, 390 | light, dark | expert | Attachments: a file with a Cyrillic or Chinese name loses its name, every one is shown as '<time>-attachment.pdf' and accented letters become '_' | `01MAFTS0SZ2PM0D2G4TJD0XGW0`, `01MAFTS0XQY0CAXS9YSECRCSQB` |
| FL37 | VM-2649 | P2 | Task page and drawer > Attachments; Integrations > Notifications > We… | 1280, 390 | light, dark | expert | One tap deletes a task's attachment for good, without a question or Undo; the same for a push device and an ended provisioning session | `01MAFTS0XQY0CAXS9YSECRCSQB`, `01MAFTS1FY5DWM6J2AA5YESTMW` |
| FL38 | VM-2650 | P2 | Automation > Pipelines > a pipeline or New pipeline > a step > Step n… | 1280, 390 | light, dark | expert | Pipeline editor: the step name field loses the focus after every letter, so a typed name keeps only its first letter | `01MAFV490CQ6K3SFT6HG6ZKBRH`, `01MAFV495N702ZB971NYETHZJE` |
| FL39 | VM-2651 | P3 | Command palette (Ctrl+K) on every page | 1280, 390 | light, dark | expert | Command palette: the Enter that confirms Japanese or Chinese text already opens the selected result | `01MAFV49VTJZ9A51J7Y5J3FCWY`, `01MAFV4A07JCS0BY75F9T4AAT2` |
| FL40 | VM-2652 | P3 | Every dialog with an autofocus field: board > Task, task page > Edit … | 1280, 390 | light, dark | expert | Keyboard: dialogs whose first field takes the focus lose it on closing (New task, Edit task, Add secret, Create token, Add MCP server …), so the next Tab starts at the top of the page | `01MAFVG1ZA4FNJTZZACTDWN8GA` |
| FL41 | VM-2653 | P2 | Controller chat and other chats with a pending request card | 1280, 390 | light, dark | expert | Chat request cards (form, questions, plan, text): everything typed or picked is lost when the chat is scrolled up, the page is left or reloaded | `01MAFW70GDM9551C51F65NAWM4`, `01MAFW70M71E059SQZ02K7GKNQ`, `01MAFW70QXHXP25ZZ3HQGFS4C0` |
| FL42 | VM-2654 | P2 | Controller chat, Needs me: a pending 'questions' request with a singl… | 1280, 390 | light, dark | expert | Chat questions card: moving through it with Tab clears the chosen answer, and Submit then sends the question as unanswered | `01MAFW71DATHXDN18N84E2MYDS`, `01MAFW71H7A2R67AC20B43D7VG`, `01MAFW71N7Y82JF9KT9FN6M9N6` |
| FL43 | VM-2655 | P3 | Controller chat with a pending form, questions, plan, text or diff ca… | 1280, 390 | light, dark | expert | Chat: text typed in the composer while the answer of a request card is being sent is erased | `01MAFW7273J0C6KDBP1VC4G1XD`, `01MAFW72AWX49C6ZYQ39EFCG1K` |
| FL44 | VM-2656 | P2 | Inbox (/inbox) > Select > Accept recommended | 1280 | light | expert | Inbox bulk 'Accept recommended': the confirmation names one answer for all questions, although each gets its own (options with the same key) | `01MAFW72WBZY8N4NPS8DFEMK18`, `01MAFW73Q061NF2VGQCPATS32G` |
| FL45 | VM-2657 | P3 | Inbox (/inbox) > Select > Resolve... | 1280 | light | expert | Inbox bulk 'Resolve': Retry after a failure sends the items again without the reason that was typed | `01MAFW748VCZW18J5X2D35Y5E9`, `01MAFW74CKDSJ4A9KACF8A191K` |
| FL46 | VM-2658 | P2 | Inbox (/inbox) on a phone > Add note | 390 | light, dark | expert | Phone inbox: pressing and holding in a card's note field (to paste or to move the cursor) starts selection mode and throws the note away | `01MAFW74Y1YVS0HTZAS16M4PS2`, `01MAFW7521G2PC43NV85B43MYP`, `01MAFW755YB28N3Q2YRCJ3DSYX` |
| FL47 | VM-2659 | P3 | Controller chat (and other chats): Queued > Edit queued message | 1280, 390 | light, dark | expert | Chat: while the owner edits a queued message, the message is delivered with its old text and the edit disappears without a word | `01MAFWB97PWXVA0DASZSSG7EFS`, `01MAFWB9C16KVNBYEPY0AGC3KK`, `01MAFWB9GASF1PB3J4SNR14AJA` |
| FL48 | VM-2660 | P2 | Pipelines (/pipelines) and project > Automation, a pipeline row | 1280, 390 | light, dark | expert | Pipelines list: a click on any text inside the Run, Test or Delete dialog opens the pipeline's page and closes the dialog, typed variables are lost | `01MAFWBA45BD87PAXSMGBR397B`, `01MAFWBA7VB5KB7CNZWTRQ8V9Y`, `01MAFWBABJACXN4P3BXNB4HVEG` |
| FL49 | VM-2670 | P2 | Needs me (/needs-me), project filter | 1280, 390 | light, dark | expert | Needs me: after the last item of the filtered project is answered the page is blank, while its filter says 'Every project' and other projects still wait | `01MAFX8RMWA2W8Y7PJVNYKK79W`, `01MAFX8RRP9QXRYGWECT5SF3RX` |
| FL50 | VM-2674 | P3 | Project > Runs (/projects/shop/runs), Flaky tests card | 1280, 390 | light, dark | expert | Flaky tests card: it says '2 quarantined' but neither shows them nor lets the owner lift a quarantine when the test is calm or not among the first ten | `01MAFY34HWM9Z8T12PD9AHEBYD`, `01MAFY34NV7TRHXAZN7H4A6Q8P` |
| FL51 | VM-2675 | P3 | Project > Automation (/projects/shop/automation#runbooks) | 1280, 390 | light, dark | expert | Automation: old links to Runbooks and links with #runbooks, #rules or #schedules open the page at its top instead of at the section | `01MAFY35ERSVJ4KHGEDC97Y00E`, `01MAFY35JJG62GC9T128MX8RCR` |
| FL52 | VM-2678 | P2 | Inbox (/inbox), the type chips; on a phone the Filters sheet | 1280, 390 | light, dark | expert | Inbox: pressing the 'Owner checks' filter chip shows a glossary text instead of filtering; only the small count at its end filters | `01MAFYK7TC4D1CMS5F3YSC7S24`, `01MAFYK7Y8REWYE48S58MNR2G2` |
| FL53 | VM-2679 | P3 | Run page > Stop; Settings > Updates & backups > Delete | 1280, 390 | light, dark | expert | Stop run and Delete backup: a dialog that is opened again still shows the error of the last failed try | `01MAFYK97BVPPHH7SMCMADDP9H`, `01MAFYK9B36VW7N1RWH86B8Y93`, `01MAFYK9EX3MA9202H1WDBKG1D` |
| FL54 | VM-2680 | P3 | Every text shown as Markdown: chats, inbox items, task descriptions, … | 1280, 390 | light, dark | expert | Links in chat, inbox and task texts: an address with parentheses is cut and opens the wrong page, <https://...> is no link at all | `01MAFYKBTQC3RBD98AFN576ZS4`, `01MAFYKCG2H2CA9MBV2SHY67RA` |
| FL55 | VM-2682 | P2 | Project > Automation > a pipeline; Settings > Rules; Settings > Skill… | 1280, 390 | light, dark | expert | After an update of VibeMachine an open page reloads itself and throws away unsaved text in the pipeline editor, Rules, the skill editor and task notes, without asking | `01MAFYV2CYT47K8760P7RA9T06`, `01MAFYV2HB0Z03HKD954EQBVA3`, `01MAFYV2N2VVEZS977RXHQTEP6` |
| FL56 | VM-2683 | P3 | Task page and task drawer > Attach files | 1280, 390 | light, dark | expert | Attachments: one empty file blocks all picked files with 'Data: must not be empty.', which names no file, while the list shows it as '1 KB' | `01MAFYWSWH4DGEMN8NY09DNFF5`, `01MAFYWT0D0DSYT7PX4DBKJAC9` |
| FL57 | VM-2684 | P3 | Any attachment list with a picture > Annotate (tried on a task page) | 1280, 390 | light, dark | expert | Picture editor (Annotate): Escape does nothing, and a click beside it closes it and drops all marks without a question | `01MAFYWW752ZNYJRSSNJ3NQ3MH`, `01MAFYWXC6D16KVNGGCFZQA83F` |
| FL58 | VM-2686 | P3 | Project > Automation > a pipeline > a git step (tag, merge, set versi… | 1280, 390 | light, dark | expert | Pipeline editor: one key press in a multi-line tag or commit message joins all its lines, and one in a JSON body turns the body into plain text without 'content-type: application/json' | `01MAFZ60J75REPFD7NZTHWQVMZ`, `01MAFZ60P2KF0WERFBZ4VSNT7D` |
| FL59 | VM-2687 | P3 | Task page or drawer > Edit | 1280, 390 | light, dark | expert | Edit task: changing one acceptance criterion splits another one that has several lines into separate criteria | `01MAFZ628AAQKZ5VKH3P0S4SJ6`, `01MAFZ62C6FT8BKYPK3Q7QGZS6` |
| FL60 | VM-2692 | P3 | Usage > Efficiency, Inbox (tooltips), Import a project, run transcript | 1280, 390 | light, dark | both | Dates and durations are written differently in a few places: 'Dec 15' beside '15 Dec' on Usage, '22/12/2026, 22:56:14' in tooltips, '1 min 60 s' in transcripts | `01MAG03QVC142C5C3SSYNSC4S9`, `01MAG03QZ60MPTM7V9VBNRPB8J` |
| FL61 | VM-2695 | P2 | Controller chat, project chats, run page transcript (/controller, /pr… | 1280, 390 | light, dark | both | Long chats lose the owner's messages: only the newest 200 of a session are shown, older ones vanish and only the agent's answers stay; chats lose their titles after 500 messages in the project | `01MAG06K7C6CX8NFYCYRGWC77A`, `01MAG06KB3E2BQMR9WPK51N5ZH`, `01MAG06KEXZTWB4Q9KDFFYBNPQ` |
| FL62 | VM-2702 | P3 | Project > Automation > a pipeline > Triggers | 1280, 390 | light, dark | expert | Pipeline trigger 'Milestone done': a milestone given by its title or in lower case is saved without a word, and the pipeline then never starts | `01MAG1GJZYDDTJ875X7QJTSNT4`, `01MAG1GK44WR2QH9HH8H56VBF2`, `01MAG1GK8KCR2WJDYFXBD5S95E` |
| FL63 | VM-2705 | P2 | Dashboard > Get to the first run, setup wizard > Ready check, Nodes, … | 1280, 390 | light, dark | both | A machine that runs sessions without Docker (native install with the host runtime) is called broken: 'runs cannot start there', and 'Start the first run' stays disabled for ever | `01MAG2C2JNX83NRFH02VDE30VA`, `01MAG2C2PHMMV9MF28JDXMKAHB`, `01MAG2C2TMNKJ5JZYF7YRCHFK8` |
| FL64 | VM-2706 | P2 | Inbox (list cards) | 1280, 390 | light, dark | expert | Inbox on a phone: an answer given on a card is not sent when the app is left within 5 seconds; the card already says 'Answered', but the question stays open | `01MAG2C3FSBCDRJX4B41BRD4NZ`, `01MAG2C3KN27F1J0RZR1AQ19NB` |
| FL65 | VM-2707 | P3 | Project > Board > Milestones, task page, New task | 1280, 390 | light, dark | expert | A project with more than 100 milestones: the newest ones are missing from the Milestones view and all pickers, and a task of such a milestone says 'Milestone: none' | `01MAG2C45TWPR8ESKAG44K6GQK`, `01MAG2C4A3D2HNFMFXGVVJXHTC`, `01MAG2C4EEGP55QB95AJ2HHWR3` |
| FL66 | VM-2710 | P3 | Project > Settings > Danger zone > Delete project | 1280, 390 | light, dark | expert | Delete project: the dialog goes on saying '1 run still live - stop it before deleting' after the run has ended, and 'Delete project' stays disabled until the dialog is opened again | `01MAG2HCQBA05D41WJMFBMRMJV`, `01MAG2HCVGTF8R3WWR4SKEVCWQ` |
| FL67 | VM-2712 | P2 | Every chat box on a phone: project controller chat, Global controller… | 390 | light, dark | both | iPhone (Safari): 'Attach files' and 'Attach a photo' in an empty chat box do nothing, the buttons vanish under the finger, so a picture can only be attached after typing something | `01MAG3N2XY63X3RDP5907SEVWF`, `01MAG3N31Y6GZW1G2R612YG6C0`, `01MAG3N364DDVVQVH762BYA1XR` |
| FL68 | VM-2713 | P3 | Workshop project, header (/projects/<workshop>), simple mode | 1280 | light, dark | simple | Workshop, simple mode: the 'More actions' menu does not close on a click beside it and even stays open when another tab of the project is opened | `01MAG3N4GA7SQC1TWXMVG6JYYX`, `01MAG3N4M144S1PX54H1Z1ED07` |
| FL69 | VM-2715 | P2 | Every dialog, sheet and phone menu (New task, Edit task, Add schedule… | 390 | light, dark | both | Phone: the Back button or gesture never closes an open dialog, menu or sheet, it leaves the page; a half-written new task, schedule or secret is lost without a question | `01MAG4E3RVDV7CGW3W2200G4DB`, `01MAG4E3X2S07TBQXAQA0V912B`, `01MAG4E40V50YW0N9FX70PFD9T` |
| FL70 | VM-2716 | P3 | Project header, Automation tab and Controller chat of an archived pro… | 1280, 390 | light, dark | expert | Archived project: its page still announces work ('Dev phase · 1 h 3 min of 4 h: more dev work', schedules 'next Wed 23 Dec, 03:00' and switched on), although nothing starts there | `01MAG4K4FRN11HXZYQ50GW8Z1P`, `01MAG4K4KK5MDBYJPJQZE9C27B`, `01MAG4K4QD7T1JDZQNQZHVB4JY` |
| FL71 | VM-2717 | P3 | Share page (/share) after sharing files from another app | 390 | light, dark | both | Share to VibeMachine (installed app on a phone): of more than 10 shared photos only the first 10 arrive, and nothing says that the rest is missing | `01MAG4MJF6EFM05N6X3KZMXKC3`, `01MAG4MJK1MFYQ8QCYE1ZW58WN` |
| FL72 | VM-2718 | P3 | Every place that renders Markdown: task description and handoff, chat… | 1280, 390 | light, dark | both | Texts of agents (task, chat, inbox): path globs lose their stars, 'src/** and docs/**' reads 'src/ and docs/'; ***bold italic*** leaves loose stars, an image shows as '!' and a link | `01MAG4PVWP12P3YCTMFZSDQVZ1`, `01MAG4PW0FGAKS2ETFZS133SHW`, `01MAG4PW491MEMA0B0H9DTZACJ` |
| FL73 | VM-2720 | P2 | Task drawer and page (Attachments, before/after shots), board cards | 1280, 390 | light, dark | both | Task with more than 200 files: the oldest ones are missing, first of all the owner's own attachment; the header says 'Attachments 200', and the board card loses its attachment marker | `01MAG58GYXPA7N24YS560TY809`, `01MAG58H2VQ6ECAZ7ZWS41XH7S`, `01MAG58H6XW8AP7KXYH87APHVS` |
| FL74 | VM-2721 | P2 | Task drawer and task page (Block, Reject), board (drop on Blocked) | 1280, 390 | light, dark | expert | Board and task: Block or Reject with a typed note closes the dialog before the master answered; when the task changed meanwhile ('Stale version') or the connection failed, the note is gone | `01MAG5DA6QYXH87E887NCWR86V`, `01MAG5DAAMERW0XQ3VKQKDJXZF`, `01MAG5DAEJB3M4542AT0T4WZWC` |
| FL75 | VM-2723 | P3 | Board, Kanban view | 1280 | light, dark | expert | Board: a card dropped on the free space of a column jumps back without a word; only the small 'Drop here' box or the cards at the top take it | `01MAG5Q3KF9GPT80RFBEZAMQBJ`, `01MAG5Q3QE9VTHSMZPZ96PBP8X`, `01MAG5Q3VQZD7H5WYEFXA08A4C` |
| FL76 | VM-2725 | P3 | Board > Milestones > New milestone | 1280, 390 | light, dark | expert | New milestone: Enter pressed twice creates the milestone twice, because the form does not look whether a save is already running | `01MAG5V4GZX52W1E8WB0ZV4QSA`, `01MAG5V4N8CP2VFAMAQ8KTSKJW` |
| FL77 | VM-2727 | P3 | Inbox > a pipeline approval; Pipelines > a pipeline > its run | 1280, 390 | light, dark | expert | A pipeline run that waits for approval and its inbox card do not lead to each other: the run page has only Cancel, the card shows the pipeline and the run as raw ids without a link | `01MAG6NH6CDPCE3XTG1VMX859K`, `01MAG6NHETBR4DQ4AYGPT11HWZ`, `01MAG6NHQTA3NHF9D3PE93WRM4` |
| FL78 | VM-2730 | P2 | Project header > Pin project; Projects > a project's menu > Pin proje… | 1280, 390 | light, dark | expert | Pinning a project before the pinned list has loaded (slow link) or after its read failed deletes all other pins, on every device and without a word | `01MAG7NBA2404A2AERJSV143YM`, `01MAG7NBGFXCYXJCB97WK0X7NG`, `01MAG7NC9YXGPBHDB7TN15213X` |
| FL79 | VM-2731 | P3 | Dashboard > Live runs | 1280, 390 | light, dark | expert | Dashboard > Live runs: the time bar uses the global time limit, not the run's own, so a run at 130 of 480 min stands there as full ('130 of 120 min') | `01MAG7NFSKCM6YXT5ZN9127YSS`, `01MAG7NFYK41AKMT86X7FGVZ5Y`, `01MAG7NG3NY7B24G2CE3WTVFJ9` |
| FL80 | VM-2732 | P3 | Dashboard > Needs you | 1280, 390 | light, dark | expert | Dashboard > Needs you: when only a chat request waits, the card says '1 open' and below it 'Nothing waits for you.' | `01MAG7NJBKJB569PG1TN6A96B5`, `01MAG7NJGSA4AXD7J21XX5Z5GD` |
| FL81 | VM-2733 | P3 | Dashboard > Needs you > a system health item | 1280, 390 | light, dark | expert | Dashboard > Needs you: when 'Got it' fails, the page says nothing; the reason is only in the button's tooltip, which a phone does not have | `01MAG7NKY5K6JZK4NVVA7SA9JD`, `01MAG7NM36C1B9NB0S7HP35PZK` |
| FL82 | VM-2735 | P3 | Project > Board (Kanban) | 1280, 390 | light, dark | expert | Board: a card loses its live mark (node, run, 'node offline') once 60 newer runs exist in the project, although its run still works; lanes then read 'open' or 'idle' | `01MAG7NNM3JM2J0W9VTDQ2BRJE`, `01MAG7NNS0A0AFV2JFGXW9SAJG`, `01MAG7NNY1EXPA3TPQR60N695K` |
| LE1 | VM-2527 | P2 | Controller with several chats (/controller, /controller?chat=<id>) | 1280, 390 | light | both | Controller chats: after 'Make main chat' the unsent text of the two chats changes places, so a message typed for one conversation is sent to the other | `01MAFERWDC06TAFS8R0VDJ8CB5`, `01MAFERWH64WHPRZH7K5A9Y5HP`, `01MAFERWMYWPRBSYSQF04EKTW6` |
| LE2 | VM-2531 | P3 | Integrations > AI, 'When an account hits its limit' (/integrations/ai) | 1280 | light | both | Keyboard: picking an option with the arrow keys in a choice that saves at once (for example 'When an account hits its limit') throws the focus back to the top of the page | `01MAFERXMP8G4TV0AQ0VWQ4T81` |
| LE3 | VM-2528 | P3 | Project controller and Controller side chat without a session (/proje… | 1280 | light, dark | simple | Simple mode: a controller chat without a session shows the internal name 'controller:<project>' or 'controller:global' in its header | `01MAFERXWMNA6ETBPKD6ZYRYM9`, `01MAFERY0M1FB4FTX1YJ7C4HRR` |
| LE4 | VM-2529 | P2 | Board > + Task (/projects/<slug>/board?new=1) | 1280, 390 | light | both | New task: a click beside the dialog or Escape closes it and throws away everything typed, without asking | `01MAFERZ1KAPYPEJPNN5E386QY`, `01MAFERZ5EZE0VAWMYPJ3N11MN` |
| LE6 | VM-2618 | P3 | Project > Controller (/projects/<slug>/controller), any chat with 'Ed… | 1280, 390 | light, dark | expert | Controller chat: 'Edit message' replaces the unsent draft for good when the page is left or reloaded, and the old message then stands in the box as a new one | `01MAFPES7ZBK2KPRYG3BFT3BBT`, `01MAFPESBSYCJKZG04JF92BN5B`, `01MAFPESFNVY964KN1HB5FNYNA` |
| LE7 | VM-2623 | P3 | Every page (Ctrl+K); Inbox (/inbox) | 1280 | light, dark | both | Keyboard shortcuts do nothing on a non-Latin keyboard layout: Ctrl+K, and in the inbox j, k, r, a, c, u and x (Ukrainian, Russian, Greek, ...) | `01MAFPRXT22AYDFSFNCQA34C4D` |
| LE8 | VM-2693 | P3 | /glossary, /share, /projects, /settings?section=general | 1280, 390 | light, dark | both | Screen readers: Glossary and Share have two h1 headings, Glossary a second main region, the Projects table header has no cells, and a hidden 'cycle' button takes the focus in Settings | — |
| LE9 | VM-2694 | P3 | every page with switches, for example Settings > Automations; Usage | 1280, 390 | light, dark | both | Windows high contrast (forced colours): every on/off switch is invisible and the bars of the usage charts are missing | `01MAG03V1PN8NTW4TJ950PHKYZ`, `01MAG03V5NDVNRHFFGRAGTH77Y`, `01MAG03V9J0PDMD5JR2T7N2A0S` |
| LE10 | VM-2708 | P3 | Project > Runs, Activity > Jobs, Project > Board > List | 390 | light, dark | expert | Phones: node, account, project and run links inside the cards of Runs, Jobs and the board's List are only 14 to 18 px high; a tap just beside one opens the run, job or task instead | `01MAG2C5N2ZPTK1Q7Y4DPM4V78`, `01MAG2C5RV722C0MDWAFGNVH0J`, `01MAG2C5WRJV9PFQMQBQ666EV2` |
| LE12 | VM-2734 | P3 | Sidebar > a project > its menu (Shift+F10 or the menu key) | 1280 | light, dark | expert | Keyboard: the sidebar's project menu (Shift+F10) loses the focus when it closes and stays open over the page when Tab leaves it | `01MAG7NQCSTY36VRERM1ZF39AB`, `01MAG7NQJKYD7GFPATBRGZDSJ1` |

### Unconfirmed suspicions (not filed)

- **simple** · New task opened in expert mode: Paths typed there are still sent after another device switches to simple mode, where the field is hidden — Seen once (the POST carried paths); needs a switch on a second device while the form is open, and keeping the input may be intended.
- **simple** · Simple mode navigation has no way to reports, digests and update notices — Inbox is an expert entry by SPEC 17.39 and the research left this as an owner question; the answer was not found.
- **simple** · New: phone Dashboard says '0/2 slots' in simple mode with two machines ready, where the other states of the line say 'working' — Seen once at 390 light in the tenth run (this confirms the older entry from code); whether simple mode should avoid the word was not looked up.
- **repos** · Install webhooks again with an empty address (after a reload the field is empty) may point the hooks back to the default URL — The empty field after a reload was not checked against a hook with an own address; the server's PATCH was not compared.
- **repos** · 'Use existing secret' offers the master's own keys (VIBEM_VAPID_KEYS) as a repo credential — Seen in the list; it was not tried whether the master accepts it.
- **nodes** · A Mac whose Docker cannot be reached is told to run 'systemctl restart docker' — Seen on two masters, but only with macOS facts put into the answer of GET /nodes; the text is fixed in packages/master/src/doctor/checks.ts:310. No Mac was available.
- **links** · LI3 at 390 px — The page stayed at the top right after the click, but the position of the note was not measured at that width.
- **errors** · History > Undo deletes a task of a project that is in the trash, although such a project should be frozen — Seen once: HG-1 of the trashed project was in the plan as 'delete' and answered 404 afterwards. A master matter, not looked up.
- **errors** · With the browser set to block all site data every page stays blank, without a word — Seen on 33 pages with a script that makes localStorage throw (lib/theme.ts:28 reads it unguarded); a real browser with that setting was not tried, and signing in needs its cookie anyway.
- **settings** · A setting that is being edited and is changed elsewhere meanwhile is overwritten without a warning: 30 staged, 99 saved through the API, the live update refreshed the version, Save stored 30 — Seen once. The row does say 'Changed just now by owner', and it may be intended; no decision was looked up.
- **settings** · Version conflict while saving: with a change through the API just before the PATCH, one try answered 409, a second try ended without a conflict message — The two tries disagree and the test intercepted the request, so the script may be the reason. The 409 message of the save bar was never seen.
- **settings** · While a save is running the model table and the run access ladder stay enabled, although the ordinary rows are disabled — Seen once; a ladder click during the save stayed as an unsaved change afterwards, so no loss was found.
- **settings** · Project settings (Advanced) offer settings that look owner-wide, such as 'Update channel' (updates.channel) and 'Send messages with' (ui.send_with); a value saved there may do nothing — Seen on two masters, both can be changed and saved in a project. Whether the master or the page ever reads the project's value was not looked up.
- **work** · Pipeline runs (50) and earlier controller sessions (50) stop silently like History and Jobs (WO9) — Read in the code only; named in the task of WO9 as places to check.
- **work** · Workbench > Browser on a phone: after Take control no keyboard opens, because the live view is no text field — Only read: the view is a div with tabIndex (BrowserPane.tsx:467). It needs a real phone.
- **work** · Workbench > Browser, Take control: Tab and Escape go to the remote page, so a keyboard user cannot leave the view — Seen on two masters, but it may be intended: the head says that keys go to the browser. The SPEC names no way out.
- **work** · Usage > Nodes: '22% now' is the last value of a node that is unreachable — Seen with a node that was gone for minutes; that it also holds after days is only read (NodesSection.tsx lastOf).
- **work** · Workbench > Terminal: Ctrl+Shift+C copies the selection but may also open the browser's developer tools — Measured on two masters that the page does not stop the browser's own action for this key (TerminalPane.tsx:485 returns false without preventDefault). Headless Chromium shows no developer tools, so the effect was not seen.
- **flows** · Runbooks: an edit is refused after the runbook was started while the dialog was open (as FL3) — Only read: runbooks/service.ts:194 and 211 update the row when a run starts and ends; named in the task of FL3.
- **flows** · Workbench > Files: a refusal that starts with a path gets a capital letter ('Src is not a file.' for src), and a binary file reads '2.9 KB' in the head and '3 KB' in the body — Seen once each at 1280, cosmetic.
- **flows** · Workbench > Terminal: the provider account list offers accounts whose login is invalid, without a word — Seen once; it was not tried whether opening such a terminal says so.
- **flows** · Phone board: while a card is held over the status chips, the lifted card covers the chips, so the target cannot be read — Seen on one screenshot (390 dark); the drop itself was not finished on an allowed column.
- **flows** · Automation, 'Execution log: N today' counts the UTC day, so around local midnight it shows the day before or after — Only read: AutomationsPanel.tsx:72. The same line is in VM-2621 (it never counts more than 20).
- **flows** · CSV exports have no byte order mark, so Excel on Windows may show Cyrillic and Chinese names garbled — Only read: ui/csv.tsx writes plain UTF-8. Excel was not available.
- **flows** · Chat, card of a followed job or run: Stop ends the run with one click, while the run page asks first — Only read: transcript/ProgressRequestCard.tsx. It may be intended; SPEC section 10 was not compared.
- **flows** · Chat, button of the waiting requests: its name reads '1 follow-ups armed, 1 requests open' — Only read: transcript/RequestsButton.tsx label. Cosmetic, also the tooltip.
- **flows** · iPhone: tapping almost any field zooms the page in, because its text is smaller than 16 px — Measured at 390 px on 26 pages: 105 of 108 fields have 12 to 14 px, only the chat box and a few others have 16 px (max-md:text-[16px]). That iOS Safari zooms in on such fields is known, but no iPhone was available.
- **flows** · Installed on an iPhone in the light theme, the clock and battery may be white on a light header — Only read: index.html sets the status bar style black-translucent without viewport-fit=cover. No iPhone was available.
- **flows** · Board > Lanes: after 'Close lane...' in the lane's settings drawer the drawer stays open and says 'Lane A is not open any more.' instead of closing — Only read: LanesTab.tsx LaneDrawer looks at the lane list from before the close, although its comment says that the drawer goes with the lane. Not tried.
- **flows** · Board > Lanes: the red error of a refused choice in a lane's menu stays over the page until the next choice works, with no way to close it — Only read: Lanes.tsx LaneMenu shows save.error in a floating box (the class of VM-2697). Not tried.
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
- Sixth run (390 dark): project Settings, Automation, Memory and Workbench, Integrations (Notifications, MCP, Deploy), Nodes, Pipelines, Updates, API tokens: text and layout heuristics only; at 1280 light the command palette and five of its setting links
- Eighth run: mode switch on the phone More page, project settings at 390 px, the workshop menu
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
- Fourth run: Integrations > MCP, edit drawer with multi-line arguments, a binary install and a pasted secret (1280 light, expert); code of the catalog, drawer, import and project matrix read
- Fifth run (1280): MCP import with broken JSON, secrets and skipped servers, Check, Delete with its secret, project matrix
- Sixth run: adding a notification channel (test-only provider) with its routing step, provider switch in the add dialog, Add dialogs of Deploy, Trackers and Registry (opened and read), MCP Check all without a node
- Eighth run: Add dialogs of Trackers, Deploy, Registry and Secrets opened; switching the sign-in method and the provider with a typed token (kept for the method, dropped for another provider)
- Fifteenth run: notification channel with Add, Add anyway and the routing step; integrations with 54 projects
- Seventeenth run: a Jira tracker, a Portainer target and an OCI registry added, tested, edited and compared before and after (a stub as the server); the Jira card used as issue source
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
- not covered: Fourth run: MCP Check, Install, Import, Delete, rename and the project matrix in the browser
- not covered: Fifth run: MCP Check all, install; model pickers, Check login, add dialog of Notifications

**repos**

- New project > Existing repository (1280 light, expert): slow test with Cancel, Escape and an edit of the URL, used name; stand-in git server
- Repos & Git (1280 light and dark, partly 390 dark): Add repo with http(s) and pasted credential, ssh with Generate and Remove key, wrong kind of credential, Edit with emptied fields, picked secret, access test after save; the Remove dialog was read, not confirmed
- Install webhooks with a Gitea stand-in: created and updated, no test delivery within 20 s, all refused (1280 light, 390 dark), address check
- Secrets global and per project: add, replace by name, delete (used, scoped, webhook secret), the 'Runs are held' banner with its Add
- Integrations > Trackers and Deploy: cards made through the API; Test, Edit, Remove, rename and switch off (Portainer), draft test (Jira stand-in)
- Eighth run: Add repo with a token and then an ssh address, deploy key card after a load and from the Board
- Tenth run: setup wizard, first project from an existing repository: Skip and Back are disabled while the access test runs, so the case of RE1 does not exist there
- Sixteenth run: one-way mirror and its Push now, two mirrors with 110 jobs, 111 pull request links
- not covered: Simple mode: nothing checked in this area
- not covered: SSH host key trust (Trust, changed key), a pasted or uploaded valid SSH key, and Test access against a real sshd
- not covered: New project: 'Create anyway' after a failed test, credentials, git provider choice; the setup wizard
- not covered: Removing a repo to the end (with its secrets), integration mode, issue sync, Reviews; mirrors only read in the code
- not covered: A webhook test delivery that arrives, other providers than Gitea, the webhook line of the integration card
- not covered: Secrets: rename, export and import, external refs; 'needs secret X' of pipelines and AI accounts and their links
- not covered: Trackers and Deploy: the Add dialog in the browser, other providers than Jira and Portainer, Issue intake

**nodes**

- Nodes list; Add node > Manual (create token, progress, revoked token, method switch); Join tokens (revoke, failed revoke)
- Node settings: number fields, invalid value, save bar, labels, taints, work windows, Reset section; behaviour when refreshes fail
- Node update dialog with an active run (1280 light, 390 dark); Update packages; pending updates and logs with patched answers
- AI accounts: Add with a refused key (422 patched), Replace token, Edit, on/off switch during replayed runs
- Code read: NodesPage, NodeSettingsCard, NodeMountsPanel, NodeHistoryCard, NodeLogsCard, NodePackagesCard, NodeSystemCard, NodeUpdateCard, JoinTokensCard, AddNodeDialog, AccountAdd, AccountAddLogin, AccountLogins, AccountsPage; ProvisionPages about half
- Fourth run, with a replay node (1280 light, expert): Resources and Settings edits over a tab switch, Remove node dialog, Drain with a run on the node, uncordon through the API
- Sixth run: pool order with six accounts, Check login (test masters answer from a fake), drain with a live run to cordoned, node removal (offline with runs: VM-2330; online with a run: refused)
- Eighth run: device login with the browser clock 90 s and 2 min ahead (prompt and result injected), staged node settings (no direct way from one node page to another, so they cannot move), node log
- Tenth run: the Drain dialog named 2 active runs correctly on a node with 2 live sessions; '0 active runs' was not seen again and is dropped
- Tenth run: time limit buttons of a live run clicked quickly (all three count), containers page with injected data (list, logs, clean up), layout of 18 pages at 200 % zoom (640 px): no overflow
- not covered: MCP (pages/mcp/**): nothing, neither code nor browser
- not covered: In the browser: cordon, drain, uncordon, remove node, rename, macOS group, mounts and env, devices and GPUs, resources table, history, deploy targets, settings save bar saved and version conflict
- not covered: In the browser: Autonomous add node and provisioning pages, copy buttons, an expired token, a machine joining with a token from the dialog
- not covered: In the browser: pool order, Check login, Refresh limits, Logins per node, device login, Log in here, model pickers (VM-2218, code not read either). No control to remove an account was found (no deleteAccount call in packages/web)
- not covered: Simple mode was not opened; phone and dark only for two dialogs
- not covered: A real master restart: the outage of NO1 was made by refusing the page's API calls
- not covered: Fourth run: removing a node to the end, the end of a drain, mounts and env dialogs (code read only), devices and GPUs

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

**errors**

- Deleted through the API, then opened by old address at 1280 light expert: task, milestone, lane (closed), memory entry, secret, pipeline, node, account, controller chat, project in the trash; unknown inbox item and job; task, milestone, memory, pipeline, node, chat and inbox answer with a clear 'not found'
- Addresses with unknown ids, slashes, non-Latin letters, %25 and broken percent sequences on projects, tasks, runs, chats, pipelines, nodes, integrations, settings
- Activity: links of about 35 rows, type, project and actor filter, Back and reload, Load older failing
- History: task, project, milestone and config kinds, more than 100 versions, skill link, Undo preview and apply (twice)
- Search page: typing, hits of a trashed project; Jobs: ?job= links (the list of 200 jobs was simulated)
- Usage: the totals of all presets, custom, reversed and unknown parameters and two project filters looked at; the run count and the per-project cost agree with GET /runs/stats; keyboard entry of a custom date; 'Where the money goes' by lane, milestone, project, mode; /runs/stats failing
- Live refresh of lanes, pipelines, secrets and skills while the socket is live
- Suspicions of the first run: (a), (b), (c) and (d) confirmed in ER6, ER6, ER5 and ER13
- Fourth run (1280 light, expert): note, Mark done, pause point and a card move answered with 500 all say so and keep the text; a session ended elsewhere shows the sign-in layer, and the form under it is kept, also after Escape and a wrong password (VM-2089 holds); a note sent offline says that nothing was sent and keeps the text (VM-2090 holds)
- Sixth run: every write refused with 403 on about 30 pages at 1280 (silent.mjs; some runs hit their time limit, so not every control was clicked): only the pin of a project (VM-2513) and the account switch (NO7) say nothing; refused WebSocket: the page says polling and catches up within 40 s
- Eighth run: failed background refresh of Dashboard, Usage, Activity, Settings and a pipeline run page, share page without a project list, links with a deleted account, secret, lane or milestone
- Ninth run (1280 light, expert; the failed reads also in simple mode on 17 screens): all reads of 62 screens failing at once and, on 61, hanging at once; then one read at a time, failed and hanging, on about 50 screens
- Tenth run: failed-read scan on the project settings, New task, New project, New pipeline and run pages of 5 states (three more places noted in VM-2628)
- Fifteenth run: the service worker for the first time: offline reload, back online, the share sheet (title, text and link arrive)
- not covered: Part 3 for the most part: failed and slow writes on the pages changed since 2026-12-15 (only Sign out was tried), 403, timeouts, a session that ends, offline and back, a refused WebSocket; whether the fixes of E1 to E10 hold on newer pages was not checked
- not covered: A purged (not only trashed) project and an archived project's links, apart from the history of an archived one
- not covered: Jobs: filters, retry, cancel, drawer; Activity time filter; search filters; Usage chart, breakdown tables, efficiency, nodes and accounts sections against the API; CSV files
- not covered: Command palette in the browser: only read in the code
- not covered: Pipelines: editor, YAML, triggers, approval, rerun, cancel, delete dialog, run page
- not covered: Simple mode, and 390 px and dark beyond ER1, ER2 and ER8
- not covered: Fourth run: 403, slow saves and a refused WebSocket; E1, E2, E3, E4, E7, E8, E9 and E10 of VM-1994 were not tried again
- not covered: Fifteenth run: a push notification and the tap on it (headless Chromium gave no permission)

**settings**

- Settings > General Advanced, 1280 light expert: 13 edits of different kinds (switch, number, slider, duration, chips, time, time range, tokens/share, feature on, default row, checklist, model rule) in one save, compared with GET /config?effective&explain and most of them again after a reload
- Settings > General Advanced, 1280 expert: Reset of 5 keys, invalid numbers (Save blocked, message names the setting), Discard, a value equal to the default is not staged
- Unsaved changes, 1280 expert: kept over section switch, Back, a sidebar link and Back, reload; shown on Integrations > Notifications too
- Default rows of per-mode groups: global and project, 1280 and 390, light, expert
- Work windows and quiet hours: typing with the keyboard, 1280, light and dark
- All 16 global and 12 project sections opened once at 1280 light expert: no failed requests and no console errors; screenshots taken, but only two of the three images of General were looked at
- Fourth run (1280 light, expert): Permissions, Rules, Prompt builder, API tokens, Preview DNS and project Tools with unsaved or invalid input; Security, Notifications, Tools and Diagnostics opened; code of Templates, Backups, Security, Notifications table and Skills read
- Fifth run (1280 and 390): Settings search with the link of all 371 keys, password form, danger switches with a wrong password, banner and Turn off now, preset dialog, permissions during a slow save, save as template, taking a backup, Revert of a version with a danger switch (refused as the spec says)
- Sixth run: permission presets (No git push, Full with an expiry), a dangerous grant with an expiry and taking it back, notification table with staged ticks, Diagnostics page, secrets import with a broken file
- Ninth run: secrets export and import (wrong file, wrong passphrase, skip, replace), 1280 light
- Tenth run: a held tool update can be skipped; Install is off while its node is unreachable; the skill editor half of VM-2589 seen in the browser
- Eleventh run: leaving the settings while a save runs; the built-in registry's address form; project settings in simple mode at 390 dark (General, Repos & Git, Secrets, Danger zone: read; one setting saved, Reset offered)
- Thirteenth run: tool drawer (a tool pin and a Nix pin saved together are both kept), Advanced (Nix), Updates & backups at both widths. Read: ToolDrawer, ToolsSection, AdvancedNix, NodeToolsTab, HeldUpdates, RegistryUsageCard, DatabaseCard, MasterUpdateCard, SecretsTransfer, RunAccessLadder, DeleteProject, Templates, NodeMountsPanel, McpSettings, McpImport, McpForAgents.
- Fourteenth run: Config as code (on, Sync now, off) and Diagnostics while a self-test runs, both at 1280 light and 390 dark. Read: GlobalSettings, AboutSettings, DiagnosticsSettings, SecuritySettings, WhatsNewCard, MemoryStatsCard, ConfigSyncPanel, ConfigChanges, ProjectArchive, PromptOverrides, NodeToolsTab.
- Fifteenth run: import dialog, backups delete dialog, leaving the skill editor and the Prompt builder with unsaved changes
- Sixteenth run: project header Pause after a refused run, node Tools with a refused sync, MCP table after a server was deleted
- Nineteenth run: round trip of the controls of Settings > General, the project settings and one node; list fields with text that was not added
- not covered: A look at the screenshots of every section except General; layout at 390 px and dark theme of all sections; simple mode everywhere, including the switch of the mode with unsaved changes (the script failed there)
- not covered: Recent changes and its Revert, History & undo, the settings search, ?group= links, unknown and old section names
- not covered: Model table, run access ladder, verification level, guard level and notification table beyond one click; JSON editor (only opened and cancelled)
- not covered: Security (password, sessions, trusted networks), permissions, tools, automations and schedules, skills, prompts, rules, templates, notifications, preview DNS, secrets, API tokens, updates and backups, diagnostics, about: only opened, no action tried
- not covered: Project settings: only General's network default row was changed; integrations, mcp, skills, prompts, rules, tools, registry, repos, secrets, permissions, danger zone, export, test machines, full access: only opened
- not covered: Fourth run: actions in Security (password), Backups, Templates, Notifications table, Diagnostics, held tool updates; Permissions dialogs (danger, presets)
- not covered: Fifth run: applying a permission preset and a dangerous grant, notification table, deleting a template or backup, held tool updates, Diagnostics actions

**work**

- Setup wizard: wrong code, short and differing passwords, reload on step 1, code without dashes, every Skip and Back, refused project, description project, reload on step 4, ready check; 1280 light and 390 dark, simple mode
- Dashboard checklist with no node and no account (1280, 390), add an API key account, first run on a replay node until the checklist disappears (1280); simple mode. The run was started through the API: Start the first run stayed disabled because the replay node has no Docker
- Projects, simple mode, 1280 light only: list, New menu, New project hints (used, emoji, CJK, long Cyrillic names), create, rename (empty, Arabic and emoji), pause now, resume from the row menu, archive, unarchive, delete, trash, restore
- New workshop dialog: opened, not submitted
- Second run, expert mode, bulk data (160 tasks, 120 inbox items), mostly 1280 light: New task with every field, Edit with a dependency of another project, edit conflict, notes, attachments picked (not uploaded), pause point and Run now dialogs opened
- Board: keyboard moves over all columns, card menu, Block with a note, mouse drag, Filters panel opened, list view with search kept over a reload, empty result
- Milestones: list, drawer and its four dialogs; lanes: open, rename, order, add, remove, close, a run start with a bad node
- Inbox with 130 items: answer, undo, leave or reload within 5 seconds, bulk accept with confirmation, bulk resolve with a reason, answered and archive lists, open card at 390
- Usage in three other time zones (1280 light)
- Sixth run: milestone check (pass, failure with a note), done by its last task, deleted elsewhere while its drawer is open; task deleted elsewhere; project in the trash; inbox mute form (read, not sent)
- Thirteenth run: Workbench > Browser with a real Chromium behind the page (1280 light and dark): typing, clicks, tabs shown, lost connection, failed close, failed read; the terminal target list; Usage > Nodes charts. Read: BrowserPane, cdp, TerminalPane (first part), WorkspaceHelpers, FileViewer, the usage sections, RunArtifacts, RunLog, ReadyCheck, FirstRunChecklist, WorkshopSide.
- Fourteenth run: Workbench > Terminal with a real node shell on a joined node (1280 light, 390 dark), also over a link with 150 ms delay: open, type, scroll back, reconnects. Run and container terminals and workspace terminals were not opened. Read: TerminalPane (rest), FirstRunChecklist, NodeSystemCard, NodeHistoryCard, usage AccountsSection.
- Sixteenth run: wizard from the setup code to the Ready check with a refused project, the first run card with a backlog task only, node shell opened and typed into, paste of two lines both ways
- Seventeenth run: Usage watched over full minutes in five ranges, relative times of nine pages against a fresh page
- not covered: Expert mode: nothing in this area
- not covered: Bulk data (100+ items, long and right-to-left text): never started
- not covered: Tasks: all New task fields saved, attachments, dependencies, subtasks, edit, status actions, undo, delete
- not covered: Board: Kanban, List, Lanes, Milestones, drag and keyboard moves, filters and their URL, card menus, drawer and task page, Run now, review and waiting states
- not covered: Milestones, lanes, memory, workbench (files, terminal, containers), runbooks, schedules and rules, workshop overview and promote
- not covered: Needs me and Inbox: every card kind, answers, undo, snooze, mute, bulk, swipe, deep links, filters, archive
- not covered: Sidebar projects (VM-2155): More, pin, reorder, context menu, collapsed rail; Projects sort and pinning
- not covered: Projects on the phone (except the trashed project page) and in dark; templates other than Generic; creating a project from an existing repository; creating a workshop; pause when the work is done; Delete now
- not covered: Setup wizard: rate limit after many wrong codes, malformed time zone or address, unfinished login, existing repository, Start the first run from the wizard; dark at 1280 and light at 390
- not covered: Second run: memory, workbench, runbooks, schedules and rules, workshops, pipelines as an editor, sidebar projects (VM-2155), task delete and undo, attachments upload, milestone create / reorder / close, inbox reject with reason, mute, discuss, swipe
- not covered: Time zones on every other page than Usage; the whole hunt before ran in UTC

**flows**

- Memory (1280 light, partly 390 dark, expert): project state edit against a write from outside, new entry, delete by link, back; code read in full
- Automation (1280 light, expert): schedule edit, fire while editing, rule, runbook and schedule dialogs closed with typed text; code of rules, schedules and runbooks read
- Workbench > Files (1280 light, 390 dark): repo and source picker only; no node with a copy was joined, so tree, search, diff and viewer were not opened
- Pipelines (1280 light, 390 dark): list, editor form and YAML view, conditions, variables, step env, Discard, broken YAML, switched-off pipeline
- Sidebar projects (1280 light): context menu, pin, unpin, Alt+arrow order, All projects
- Inbox: Discuss on a slow connection and closed with Escape (1280), reject with a reason that is too short and then accepted (390 light); the Mute menu was opened without a check of its result
- Settings: Recent changes and Revert of one setting while another was changed through the API (1280 light): correct; skill editor with unsaved text
- A failed background refresh (503 for 10 s) on 14 pages at 1280 light; Inbox kept its content
- Fourth run (1280 light, expert): New workshop with a failing repo and with no ready node; pipeline Run dialog with lines it cannot read (noted on VM-2580); the run page while the first step runs
- Fifth run (1280 light and dark, 390 dark, expert): pipeline run page with a failed step and rollback, rerun, cancel, Test dialog; runbook run with a missing input; milestone create, key check, reorder by mouse, keys and touch; ordered lane and pinned projects by touch; task delete; inbox swipe right with Undo and long press; workbench with a scripted run: tree, search, diff, big, binary, empty an…
- Sixth run (1280 light, expert): workshop promotion, project export and import as a new project, pipeline triggers (task verified and done), approval from the inbox, saving a pipeline with seven trigger types and rules (nothing lost)
- Eighth run (1280 and 390, light and dark, expert): rule edit with commas and digits, typing in the pipeline editor, workshop start box, live limits, execution count, notes across tasks, a task with markup and Arabic or Japanese text, a runbook with an empty default, unknown addresses below each page
- Ninth run (1280 and 390, light and dark, expert, with a replay node): rules on a real run, workshop chat and project controller with a second message, Stop, drafts across tabs, note into a dev run, inbox mute and unmute, import into an existing project (merge and replace), webhook and merge triggers, pressing Enter twice in the lane and milestone dialogs
- Tenth run: Workbench > Files with a real node and a live run (1280 light): tree, big, long, binary, empty, non-Latin and missing files, diff with 30,000 lines, name filter, search in contents with a jump to line 29,999, downloads, switching the repository; a message to a chat whose node is gone is refused and the text stays
- Eleventh run: typing with real key presses into about 590 fields of the screens and their New/Add/Edit dialogs (1280 light, expert); opening, tabbing through and closing about 80 dialogs and menus with the keyboard; attachments of a task (add, remove, non-Latin names); push devices
- Twelfth run: chat request cards of every kind (form, questions, plan tried; the others read), bulk actions of the inbox, long press on a phone, queued messages, dialogs of pipeline rows (1280 light and 390 dark, expert)
- Thirteenth run: Needs me with the project filter at both widths. Read: NeedsMePage, QuestionGroup, ReasonDialog, Confirmations, SessionMenu, Composer, AccountAddLogin, FirstProjectFields, ModelPicker, scheduler.
- Fourteenth run: Runs tab, Flaky tests card with 13 seeded tests, and the old links into the Automation tab, both at 1280 light and 390 dark. Read: ProjectFrame, AuthGate, CycleMetrics, FlakyTests, ModelScorecard, Reviews, RepoAccess, UiShots, DesignScreens, activity, RunProfile, limitPace, commands, markdown, Transcript.
- Fifteenth run, both masters (1280 light, 390 dark): reload after an update in five editors, a runbook from its form to its chat, a pipeline run on a node with Cancel and its page, type filter chips of the inbox, Stop dialog, attachments and Annotate; edit round trips (all fields set through the API, one changed in the form, then compared) of pipelines, runbooks, tasks and lanes
- Sixteenth run: a controller chat with 230 and 530 owner messages, chat titles after 500 newer messages
- Seventeenth run: 'Milestone done' trigger on a real milestone (exact key, lower case, title, unknown key), odd text in twelve add dialogs, over-long titles of tasks and milestones (taken)
- Nineteenth run: phone Back with nine overlays open, an archived project, the share target with a real service worker, a Markdown sample, CSV files, two tabs
- Twenty-second run: Dashboard cards (limits, Needs you, a failed 'Got it'), pins on a slow link and after a failed read, the live marks of the board with 61 newer runs, the sidebar's project menu by keyboard
- not covered: Runbook runs; workbench terminal, browser and containers with a live node (need Docker); workbench Files with a copy of a repo
- not covered: Pipelines: tag, CI, milestone and schedule triggers that really fire
- not covered: A message to a sleeping chat whose node is unreachable (the second way into FL29)
- not covered: Undo of an attachment through History; simple mode of these pages
- not covered: Fifteenth run: acceptance with several lines in the milestone form (only tried for tasks); the end of a pipeline step (the test node has no Docker, the step was cancelled)

**lead**

- Sweep (sweep.mjs, layout, console, contrast, nested targets, names): every seeded screen at 1280, light and dark, simple and expert mode; run pages of every seeded mode and status at 1280 in expert mode
- Sweep at 390, expert mode, light: about 112 of 138 screens (stopped for memory); contact sheets looked at for 28 of them
- Live runs with a replay node: Dashboard, Runs, Board, drawer, run page, node page, Usage (1280, expert) and Dashboard, Runs, Board, run page, Projects, project controller (390, simple): each page equal to its reloaded version after the run
- Controller with several chats: new chat, first message, unread mark, session end, make main (1280, and make main at 390)
- Keyboard walk with Tab: 22 screens at 1280, expert mode: every stop has a name and a visible focus ring, none is covered
- Second run: sweep at 390 px in dark (simple and expert mode, 151 screens each) and in light in simple mode (151 screens): no page scrolls sideways, no broken images, no cut text; contact sheets looked at for all 390 dark screens in simple mode
- Eighth run: chat drafts while a sent message is edited, project switch during a send and during an edit (nothing mixes), shortcuts with a Cyrillic layout
- Sixteenth run: axe-core over about 145 screens (expert at 1280 light and 390 dark, simple at 390 light); forced colours: 12 screens looked at, the switches and the usage chart on both masters
- not covered: Controller chats: rename, close, limit of 5, drafts with attachments
- not covered: Reduced motion, zoom 200 %, real screen reader
- not covered: Second run: the 390 px dark screenshots of expert mode were checked by the script only, not looked at

<!-- END report.py -->
