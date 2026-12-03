# UI audit round 2 (VM-597): the findings filed as tasks. Not product code — a research record kept in git so a killed
# run does not lose it. `python3 docs/research/ui-audit-2026-12-03/file.py` files them (see file.py); screenshot paths
# point at the run's /tmp/audit/** (not in git), the filed tasks carry them as artifacts.
REPORT = 'docs/research/UI-AUDIT-2026-12-03.md'
FOOT = (
    '\n\nFound by UI audit round 2, VM-597 (report ' + REPORT + '; throwaway masters from this tree on test ports, '
    'seeded with scripts/seed-ui.mjs; live node = a node agent process in the VM-266 replay mode).'
)


def t(id, title, prio, labels, ms, screen, variants, wrong, expected, cause, acc, shots, kind='bug'):
    return dict(id=id, title=title, prio=prio, labels=['ui'] + labels, ms=ms, screen=screen, variants=variants,
                wrong=wrong, expected=expected, cause=cause, acc=acc, shots=shots, kind=kind)


E2E = 'e2e (e2e/screens.spec.ts) at 1280 and 390 px covers it'

TASKS = [
    t('d1', 'History revert turns danger switches back on without the owner password or auto-revert, and a controller token can do it',
      1, ['security', 'history', 'settings'], 'M8', 'History & undo `/history?entity=config` (API `POST /history/revert`)',
      'all (server side)',
      'Reproduced on a throwaway seeded master: the owner turned `controllers.allow_security_changes` on with the password '
      '(config v3) and off (v4). `POST /history/revert {entity: config, id: global, version: 3}` with the owner session and '
      '**no password** → 200, the switch is on again with `until: null` (no auto-revert). Then, with a `controller:global` API '
      'token: revert to the "on" version → 200, `GET /config/danger` shows "Controllers can change security settings" until '
      'null — while the same token\'s `PATCH /config {controllers: {allow_all: true}}` is refused with 403 "only the owner can '
      'change controllers.allow_all". History & undo offers "Revert to vN" on these versions in the UI.',
      'A config revert goes through the same guards as `PATCH /config` and `POST /config/danger`: owner-only keys stay '
      'owner-only, turning a danger switch on needs the re-entered owner password and gets its auto-revert (DESIGN.md '
      '"Danger zone switches", decision 51; API.md `POST /config/danger`). A revert that would turn a switch on is refused '
      '(or skips those keys with a note). Check the project `config_overrides` revert path the same way.',
      '`packages/master/src/history/service.ts:268-269` (case `config`: `repos.config.put(values.data)` without the checks '
      'of `packages/master/src/config/service.ts:225-244`).',
      ['POST /history/revert of a config version that turns a danger switch on is refused without the owner password and for controller tokens (unit + API test)',
       'Owner-only config keys cannot be changed through a revert by a controller token (test)',
       'History & undo shows the refusal reason inline; e2e at 1280 and 390 px'],
      ['/tmp/audit/d/i-dark-d-history.png', '/tmp/audit/d/ev-history-revert.txt']),

    t('a1', "Inbox 'Got it for all N like this' groups unrelated health checks: one click mutes 'Node is offline' with an environment warning",
      1, ['inbox', 'health'], 'M8', 'Inbox `/inbox` (health rows and health item detail)', '1280/390, light/dark',
      "Open health items 'Environment shop/dev: warning' (dedup key `doctor:environment.<id>`) and 'Node pi5-master is "
      "offline' (`doctor:node.connection@<id>`) both offer 'Got it for all 2 like this'. One click acknowledges both and keeps "
      'the node-offline check quiet for up to 24 h, although the owner only meant the environment warning. Every '
      'self-test (`doctor:`) item is one family because the key is cut at the first `:`.',
      "'All N like this' only for items of the same check (the VM-447 intent: `guard:<id>` → `guard`). For `doctor:` keys "
      'compare the check name (`doctor:environment`, `doctor:node.connection`).',
      '`packages/web/src/pages/InboxPage.tsx:178-189` (`checkPrefix` / `similarOpen`).',
      ["An environment warning and a node-offline item never share 'all N like this'; two node-offline items do (unit test of checkPrefix)",
       'e2e at 1280 and 390 px: Got it for all acknowledges only the same check'],
      ['/tmp/audit/a/ev-gotit-all.png', '/tmp/audit/a/3101-light-d-det-open-health-P9G1.png']),

    t('e1', "Node Overview: Health tile 'ok' and self-test 'Docker … running' next to 'Docker unavailable' — the page shows a stale self-test",
      1, ['nodes', 'health'], 'M7', 'Node page › Overview `/nodes/<id>` (live node)', '1280/390, light/dark',
      "Live node `audit-live` whose Docker became unreachable after the master's start-up self-test: header pill 'docker "
      "down', Problems 'error · Docker unavailable', Nodes list 'Docker unavailable', System 'Docker not reachable' — but the "
      "Health tile says green 'ok · 4 checks' and the Self-test card lists 'ok · Container runtime — Docker on audit-live is "
      "running'. GET /doctor: the last full report is from the master start (trigger `upgrade`) and was never re-run; the "
      "card header ages ('2 min ago' → '18 min ago') while the tile stays ok. The health watch (2 min tick) had already "
      "raised the inbox item 'Container runtime (audit-live): failing', so the inbox and the node page disagree.",
      'Health tile and Self-test reflect the current state: merge the watch results (doctor/watch.ts evaluates the node '
      'checks every 2 min) or the live heartbeat facts (docker_ok, problems) into the tile, or mark the report stale with '
      "Run now — never a green 'ok' tile while the node has an error problem (DESIGN.md §5 Node detail: Overview "
      'StatTiles Health; §6 no contradictory states).',
      '`packages/web/src/pages/NodesPage.tsx:827-851` and `:886-888` (Health tile from the last full report only); '
      '`packages/master/src/doctor/checks.ts:309-323` (runtime check only in the full report); watch tick results not stored.',
      ['A node with an error problem never shows a green Health tile; the self-test card marks results older than the newest watch result as stale or shows the newer one (unit test)',
       'e2e at 1280 and 390 px with a node whose heartbeat says docker_ok=false after an ok self-test'],
      ['/tmp/audit/e/live-overview-stale-selftest-light-d.png', '/tmp/audit/live/light-d/node-audit-live-overview.png',
       '/tmp/audit/live/dark-p/node-audit-live-overview.png']),

    t('e2', "Node Problems: 'Docker unavailable since just now' forever — 'since' is the latest heartbeat, not when Docker went down",
      2, ['nodes'], 'M7', 'Node page › Overview `/nodes/<id>` (Problems card), Nodes list', '1280/390, light/dark',
      "Docker was unreachable from the node's start (12:00:38) on, yet the Problems card said 'since just now' at 12:02, "
      '12:10 and 12:20. API: `problems[0].since` equals `last_heartbeat.at` on every poll.',
      "'since' = the first heartbeat with docker_ok=false, kept until it recovers (DESIGN.md §6: relative times with the "
      'absolute time in the title must mean something).',
      '`packages/master/src/nodes/problems.ts:114-120` (`since: hb.at` for docker_unavailable).',
      ["A docker_unavailable problem keeps the time of the first failing heartbeat across later heartbeats (unit test)",
       'e2e at 1280 and 390 px: the Problems card shows the original age'],
      ['/tmp/audit/e/live-overview-stale-selftest-light-d.png']),

    t('e3', "Node page shows failed probes as clean results: Updates tile '0 · checked' after a failed check, System › Docker zero counts and 'reported no containers' under the error",
      2, ['nodes'], 'M7', 'Node page › Overview (Updates tile) and › System (Docker) `/nodes/<id>`, `/nodes/<id>/system`',
      '1280/390, light/dark',
      "1) Heartbeat `system.updates = {source: 'unavailable', count: 0, error: 'the check failed: …'}`: the Overview Updates "
      "tile shows '0 · checked 2 min ago' (reads as 'checked, nothing pending'), while the System tab of the same node says "
      "'Updates: not checked: the check failed'. 2) System › Docker with Docker unreachable: the red 'The node cannot read "
      "Docker' error plus '0 running · 0 containers · 0 images (0 B) · 0 volumes · reported 1 min ago' plus the empty state "
      "'This node reported no containers, images or volumes' — nothing was read.",
      "Show the failure: Updates tile '–' with 'check failed' (as NodeSystemCard does); on an inventory error only the "
      'error with what to do, no zero counts and no empty state (DESIGN.md §6: errors inline with retry; empty states only '
      'when truly empty).',
      '`packages/web/src/pages/NodesPage.tsx:872-880` (ignores `source`/`error`); '
      '`packages/web/src/pages/containers/ContainersPanel.tsx:92-105` and `:134-140`.',
      ["Updates tile shows 'check failed' when the heartbeat's update check failed (unit test)",
       'System › Docker with an inventory error shows no counts and no empty state (unit test)',
       'e2e at 1280 and 390 px'],
      ['/tmp/audit/live/light-d/node-audit-live-overview.png', '/tmp/audit/live/light-d/node-audit-live-system.png',
       '/tmp/audit/e/live-system-docker-light-d.png']),

    t('e5', "Dashboard hides node problems: run cards on an unreachable node look healthy, the Nodes card drops 'Docker unavailable'",
      2, ['dashboard', 'nodes'], 'M5', 'Dashboard `/`', '1280/390, light/dark',
      "1) Live run cards of runs on the unreachable node pi5-master keep blue progress bars and live minutes with no "
      "warning, while the Nodes card on the same screen says 'pi5-master unreachable · last seen 7 min ago' (minutes later "
      "the runs were lost). 2) Live node audit-live with Docker unreachable: the Nodes list says 'Docker unavailable' in red, "
      "the Dashboard Nodes card shows a plain green 'ready' row with meters — its Docker line disappears on error.",
      "Run cards show the node state (e.g. a red 'node unreachable' note, greyed bar) like the chat status bar's 'node "
      "offline' pill; node rows show the node's main problem like the Nodes list (VM-469). DESIGN.md §5 Dashboard (live run "
      'cards, node meters), §6 consistency.',
      '`packages/web/src/pages/DashboardPage.tsx:293-390` (RunCard ignores the node), `:507-560` (no problems); '
      '`packages/web/src/pages/containers/ContainersPanel.tsx:162` (returns null on error).',
      ['A live run card on an unreachable node carries a node warning (unit test)',
       "A node with a problem shows it on the Dashboard Nodes card (unit test)", 'e2e at 1280 and 390 px'],
      ['/tmp/audit/shots/dark-d/dashboard.png', '/tmp/audit/live/light-d/dashboard.png', '/tmp/audit/live/light-d/nodes.png']),

    t('e6', "Nodes '4/1 run slots in use' (and Dashboard Runs '4/1'): runs on an unreachable node count against the ready nodes' slots",
      2, ['nodes', 'dashboard'], 'M7', 'Nodes `/nodes` summary, Dashboard `/` Runs KPI', '1280/390, light/dark',
      "One ready node (max_runs 1) and an unreachable node still holding 3 'running' runs: Nodes summary '1/2 ready · 4/1 "
      "run slots in use · 1 session', Dashboard KPI 'Runs 4/1'. Used > total reads as a bug (VM-358 fixed the controller "
      'session part of the same symptom; this is a different cause).',
      "Numerator and denominator over the same nodes, e.g. '1/1 run slots in use · 3 on unreachable nodes' — never used > "
      'total (DESIGN.md §5 Dashboard KPI runs/slots).',
      '`packages/web/src/ui/slots.ts:28-35` (slots of ready nodes) vs `:45-58` (every active work run); used at '
      '`packages/web/src/pages/NodesPage.tsx:339-344` and the Dashboard Runs KPI.',
      ['runSlots/runKpi never report more used than total; runs on unreachable nodes are named apart (unit test)',
       'e2e at 1280 and 390 px with runs on an unreachable node'],
      ['/tmp/audit/live/light-d/nodes.png', '/tmp/audit/live/light-d/dashboard.png', '/tmp/audit/live/dark-p/nodes.png']),

    t('e7', "Remove node dialog on an online node with active runs says 'drain it first' — the page has no Drain — and lets the owner submit into a refusal",
      2, ['nodes'], 'M7', 'Node page header › Remove node… `/nodes/<id>`', '1280/390, light/dark',
      "Live node with 1–2 active runs. The dialog says 'A node with active runs is refused while it is online — drain it "
      "first.' The header offers only Diagnose / Remove node… / Cordon (no Drain in this build), and the Settings row says "
      "'drain with vibem node drain'. The dialog does not say that this node has active runs; typing the name enables "
      "'Remove node', which the master refuses.",
      "The dialog states the node's situation ('audit-live has 2 active runs: cordon it and let them finish, or drain with "
      "`vibem node drain`') and disables Remove while it would be refused; never point at an action the page lacks (DESIGN.md "
      '§5 Node detail: the Cordon / drain row says where the actions are; §6 destructive actions confirm naming the object).',
      '`packages/web/src/pages/NodesPage.tsx:1201-1209` (static text, no active-run check); `NODE_DRAIN_OFFERED` `:224`.',
      ['Remove node on an online node with active runs names them and is disabled with the reason (unit test)',
       'e2e at 1280 and 390 px'],
      ['/tmp/audit/e/removenode-light-d.png', '/tmp/audit/e/removenode-dark-p.png']),

    t('e8', "Node › System › Disks names a containerised node's disk '/usr/sbin/docker-init' (its first file bind mount)",
      3, ['nodes'], 'M7', 'Node page › System `/nodes/<id>/system`', '1280/390',
      "Node agent in a container: Disks row '/usr/sbin/docker-init ext4 249.9 GB free of 456.9 GB'. /proc/mounts lists the "
      'root device first at /usr/sbin/docker-init (a bind-mounted file), then /nix, /etc/hostname, …; the collector keeps '
      'the first mount per device.',
      "Prefer '/' or the data dir mount of the device (skip file bind mounts, prefer the shortest directory path) so the "
      'owner sees a meaningful mount point.',
      '`packages/node/src/system-info.ts:100-104`.',
      ['A /proc/mounts fixture with a file bind mount first reports the directory mount point (unit test)',
       'e2e at 1280 and 390 px of the System tab'],
      ['/tmp/audit/live/light-d/node-audit-live-system.png']),

    t('a2', "Inbox detail 'default applies at 11:57' drops the date: tomorrow's auto-resolve reads as already past",
      2, ['inbox'], 'M5', 'Inbox item detail `/inbox?item=<id>` (morning digest and other items with auto_resolve_at)',
      '1280/390, light/dark',
      "Morning digest with auto_resolve_at 2026-12-04T11:57Z, seen at 12:15 on 3 Dec: 'default applies at 11:57'. Agent "
      "decisions on the same screen say 'confirms itself 5 Dec, 10:57'.",
      'The same formatter as the agent-decision line (clock today, `d MMM, HH:mm` otherwise); DESIGN.md §6 times must not '
      'mislead.',
      '`packages/web/src/pages/InboxPage.tsx:1193` (`clock()` instead of `untilText()`).',
      ["An auto_resolve_at on another day shows its date (unit test)", 'e2e at 1280 and 390 px'],
      ['/tmp/audit/a/ev-digest-time.png', '/tmp/audit/a/3101-light-d-det-open-digest-7VDG.png']),

    t('a3', "Global controller forgets every earlier session once the current one has ended ('Your first message starts the session')",
      2, ['controller'], 'M5', 'Global controller `/controller`', '1280/1440/1920, light/dark',
      "After the global controller session was lost (its node went unreachable), `/controller` shows the empty intro and "
      "'Your first message starts the session.'; the earlier transcript and any 'Show earlier session' link are gone and "
      "the composer loses its model chip. The project controller in the same state shows 'Show earlier session (2 more)'.",
      'Like the project controller (VM-96): earlier sessions load above the composer, the hint does not claim a first '
      'message (DESIGN.md §5 Global controller = the Controller layout).',
      '`packages/web/src/pages/Pages.tsx:33-60` passes no project id; `packages/web/src/pages/controller/ControllerChat.tsx:155-158` '
      'learns the history project only from a loaded session (GET /controller 404 → none).',
      ["With no current global session the page offers 'Show earlier session' when there are earlier ones (unit test)",
       'e2e at 1280 and 390 px'],
      ['/tmp/audit/a/ev-gc-history-gone.png', '/tmp/audit/shots/light-d/global-controller.png']),

    t('b1', 'Phone: the top rows of the composer slash menu (/help, /status) slide under the sticky chat status bar and cannot be read or tapped',
      2, ['controller', 'chats'], 'M5', 'Project › Controller and › Chats (a chat) — composer slash menu', '390 px, light/dark',
      "Type '/' in the composer at 390×844: the listbox (max 320 px) is taller than the space between the sticky status "
      "block and the composer, and the status block paints over it. In a chat /help and /status are fully hidden: "
      "elementFromPoint at the preselected /help row returns the 'Node pi5-master offline' note (listbox scrollTop 0). In "
      'the controller /help is hidden. A chat title row alone brings the status bar down to ~305 px, so it happens without '
      'the offline note too.',
      'The whole menu visible above the composer (DESIGN.md §4 Composer / SlashMenu: max 320 px / 45 % of the viewport, '
      'scrolls): cap its height to the free space below the sticky block, or lift it above.',
      '`packages/web/src/ui/Composer.tsx:317` (listbox `absolute bottom-full z-30` inside the composer `sticky bottom-0 z-10`, '
      '`packages/web/src/pages/controller/ControllerChat.tsx:640`) vs the status block `sticky z-[15]` (`ControllerChat.tsx:422`).',
      ['At 390 px every slash menu row is visible and hit-testable in a chat (title + offline note) and in the controller',
       'e2e at 1280 and 390 px'],
      ['/tmp/audit/b/slash-chat-phone-dark-crop.png', '/tmp/audit/b/slash-phone-_projects_shop_controller-light.png',
       '/tmp/audit/b/slash-light-p.png']),

    t('b2', 'Phone: Board settings popover opens past the screen bottom over the tab bar; scrolling to it slides it over the sticky project header',
      2, ['board'], 'M5', 'Project › Board `/projects/<slug>/board` › Filters › Board', '390 px, light/dark',
      "At 390×844 the popover (absolute, z-30) spans y≈605–870 (> 844), covers the tab bar and cuts its last line ('…or with "
      "its ⋮ menu.'). Scrolling the page to reach it moves it to y 140–405 on top of the sticky project head (status pill, "
      'Pause / Run now, tabs).',
      'On phones a bottom sheet (like the Filters sheet) or a popover that fits between the sticky header and the tab bar '
      '(DESIGN.md §3 phone layout).',
      '`packages/web/src/pages/board/BoardPage.tsx:600` (`absolute right-0 z-30 mt-1 w-72`, no max height / viewport fit; the '
      'sticky project head is z-20).',
      ['At 390 px the Board settings fit the viewport above the tab bar and never cover the sticky header',
       'e2e at 1280 and 390 px'],
      ['/tmp/audit/b/board-settings-light-p.png', '/tmp/audit/b/pop-phone-end-light.png']),

    t('b5', 'Expected states log failed requests as console errors: Settings › Registry (409 node-images?target=run) and an unknown chat id (404 runs/<id>)',
      3, ['settings', 'chats'], 'M5', 'Settings › Registry `/settings/registry`; Chats `/projects/<slug>/chats/<unknown id>`',
      '1280/390, light/dark',
      "1) Every visit of Settings › Registry logs 'Failed to load resource: 409' for `GET /api/v1/registry/node-images?target=run`; "
      "the 409 only means 'this master has no run image (VIBEM_RUN_IMAGE is not set)', which the Run images card shows as a "
      "note. 2) An unknown chat id logs a 404 for `GET /api/v1/runs/<id>` although the page handles it ('Chat not found', "
      'VM-402). Same class as VM-414 (global controller 404). The automated pass over 166 screens × 4 variants found no '
      'other console errors.',
      'Expected states answer 200 with a state field (or the UI asks a list it can filter) so the console stays clean — the '
      'e2e and click-QA suites treat console errors as failures (docs/design/CLICK-QA.md).',
      '`packages/web/src/pages/settings/NodeImagesCard.tsx` (run image query); `packages/web/src/pages/chats/ChatsPage.tsx` '
      '(run query for the route id); the registry route answering 409.',
      ['No console error on Settings › Registry without a run image and on an unknown chat id (e2e console check at 1280 and 390 px)'],
      ['/tmp/audit/shots/light-d/settings-registry.png', '/tmp/audit/b/chat-unknown-light-d.png']),

    t('c1', 'Run › Live: a failed monitor request replaces the whole right column with one bare red line of the raw socket error, no cards, no retry',
      2, ['runs'], 'M5', 'Run page › Live `/projects/<slug>/runs/<id>?tab=live` (running run, connected node)',
      '1280/390, light/dark',
      "Running run on the connected node audit-live whose Docker is unreachable: `GET /runs/<id>/monitor` answers 502 and "
      "the right column shows only red text 'Monitor unavailable: Connect ENOENT /tmp/audit/no-docker.sock.' (a raw "
      'node-side error). Resources (the run limits are known), Processes, Background jobs, Ports, Child containers, Browser '
      'session and Now disappear; no Retry, no framed notice, nothing says which node or what failed. On phones the line sits '
      'between the control card and the transcript filters. Related to VM-373 (disconnected node), but a different state.',
      "Keep the monitor cards with '–' (limits from the run), a framed notice naming the cause in plain words ('audit-live "
      "cannot reach Docker; live resources unavailable') with Retry (DESIGN.md §6 errors inline with retry; Run monitor "
      'panel section).',
      '`packages/web/src/pages/runs/RunLive.tsx:167-168` (`monitor.error` replaces MonitorColumn with `<Note tone="red">`).',
      ['A monitor error keeps the cards and shows a framed notice with Retry (unit test)', 'e2e at 1280 and 390 px with a mocked 502'],
      ['/tmp/audit/live/light-d/run-dev-running-K9JQ97-live.png', '/tmp/audit/live/dark-p/run-dev-running-K9JQ97-live.png']),

    t('c7', "Run › Live: two 'Pause' buttons with the same label and icon — the header one pauses the whole project, the control bar one the run",
      3, ['runs'], 'M5', 'Run page › Live `/projects/<slug>/runs/<id>?tab=live`', '1280/390, light/dark',
      "The project header shows 'Pause' (title 'Pause the project') and the run control bar 280 px below shows 'Pause' (aria "
      "'Pause run') with the same icon; on phones both are the same icon. An owner who wants to pause the run can pause "
      'the project instead.',
      "Distinct labels: 'Pause project' in the header (or secondary on the run page) and 'Pause run' in the control bar "
      '(DESIGN.md §4 RunControlBar).',
      '`packages/web/src/pages/ProjectPage.tsx` (header Pause) vs `packages/web/src/pages/runs/RunLive.tsx` (control bar).',
      ['On a live run page the two pause actions have different visible labels (unit test)', 'e2e at 1280 and 390 px'],
      ['/tmp/audit/live/light-d/run-dev-running-K9JQ97-live.png', '/tmp/audit/live/dark-p/run-dev-running-K9JQ97-live.png']),

    t('c9', "Workbench Files with no node: 'once a node is online' though none exists; no Add node; file prompt and Diff vs main still offered",
      3, ['workbench'], 'M5', 'Project › Workbench › Files `/projects/<slug>/workbench/files` (install without a node)',
      '1280/390, light/dark',
      "Empty master (no node): 'No node is connected: files come from a node's copy of the repo and show again once a node "
      "is online.' — no node to come online, no Add node link; the right pane still says 'Pick a file in the tree, search "
      "the contents, or show the diff…' and 'Diff vs main' is enabled. The repo select reads 'workspace (workspace)'. "
      'VM-401 fixed the same class for Open terminal / Open browser.',
      "With no node: 'Add a node to browse files' + Add node; Diff vs main disabled with the reason; the repo select without "
      'the repeated role (DESIGN.md §6 empty states offer the one next action).',
      '`packages/web/src/pages/workbench/FilesPane.tsx:114` (text), `:225` (`${r.name} (${r.role})`).',
      ['Workbench Files without any node offers Add node and disables Diff vs main with the reason (unit test)',
       'e2e at 1280 and 390 px on an empty master'],
      ['/tmp/audit/empty/light-d/shop-workbench.png']),

    t('c10', "Environments: disabled 'Request deploy' says 'A deployment of this environment is in progress' while it only waits for approval",
      3, ['environments', 'deploy'], 'M8', 'Project › Automations › Environments `/projects/<slug>/automations`',
      '1280/390, light/dark',
      "prod card: pills 'waits for approval' + 'gated', Last deploy 'pending approval', footer 'The deploy waits for your "
      "approval — open it in the inbox.'; the disabled Request deploy button's title says 'A deployment of this environment "
      "is in progress' (pending_approval counts as active).",
      "The reason matches the state: 'A deploy of prod waits for your approval in the inbox' (DESIGN.md §6 disabled "
      'controls say why).',
      '`packages/web/src/pages/environments/EnvironmentsSection.tsx:339` (busy includes pending_approval), `:439`, `:662`.',
      ['A pending-approval deploy gives its own disabled reason (unit test)', 'e2e at 1280 and 390 px'],
      ['/tmp/audit/shots/light-d/shop-automations.png']),

    t('d2', "Project Danger zone shows a global danger switch as the project's own ('1 switch on'); its toggle cannot turn it off",
      2, ['settings', 'danger'], 'M8', 'Project › Settings › Danger zone `/projects/<slug>/settings?section=danger`',
      '1280/390, light/dark',
      "With 'Controllers may approve gated actions' on in Settings › Security (global layer), the project Danger zone "
      "('this project') shows the switch on with 'on · 1 h 0 min left' and '1 switch on'. Turning it off sends "
      '`POST /config/danger {switch: allow_approvals, on: false, project}` → 200, but only writes null on the project layer: '
      'the global switch stays on, the toggle stays checked, the banner keeps counting down. Nothing says the value is '
      'inherited.',
      "The project card shows its own layer: an inherited global switch is marked 'on globally' (link to Settings › Security "
      '/ the banner\'s Turn off) and the project toggle is disabled with that reason or turns it off where it is set '
      '(DESIGN.md "Danger zone switches"; §6 no dead controls).',
      '`packages/web/src/ui/DangerSwitches.tsx:65-75` (reads the effective config) + `packages/master/src/config/service.ts:613` '
      '(off writes null on the project layer).',
      ['A globally-on switch is shown as inherited in the project Danger zone and its project toggle does not pretend to turn it off (unit test)',
       'e2e at 1280 and 390 px'],
      ['/tmp/audit/d/i-light-d-banner-pdanger.png', '/tmp/audit/d/pdanger-after-off.png', '/tmp/audit/d/i-light-p-pstrip-danger.png']),

    t('L1', "First-run setup names only 'docker compose logs master' for the setup code (native installs: journalctl) and breaks the command mid-word on phones",
      2, ['setup', 'install'], 'M8', 'First-run setup wizard `/` on a master without an owner password (step 1 "Enter the setup code")',
      '1280/390, light/dark',
      "Step 1 says 'Find it in the master log:' and shows only `$ docker compose logs master | grep \"setup code\"`. Native "
      'installs (VM-20/VM-582, systemd units) print it to the journal: docs/INSTALL-NATIVE.md:41 says `journalctl -u '
      "vibemachine-master`. On 390 px the `break-all` command block splits the word: 'grep \"setup cod' / 'e\"'. Step 4: the "
      "selected git-provider radio is the browser's default blue, not the accent.",
      'Name both ways (compose and native: `journalctl -u vibemachine-master | grep "setup code"`), or the one the master '
      "knows it runs under; commands wrap at spaces only (DESIGN.md §4 CommandBlock: dark terminal surface with Copy); "
      "radios in the accent colour (DESIGN.md §2 --ac).",
      '`packages/web/src/auth/SetupWizard.tsx:303-306` (one command, `break-all`, surface #14171C instead of the terminal '
      'surface #0B0D10).',
      ['Setup step 1 shows the native (journalctl) command next to the compose one (unit test)',
       'At 390 px no word of the command is split (e2e at 1280 and 390 px of the setup wizard)'],
      ['/tmp/audit/lead/setup-dark-p.png', '/tmp/audit/lead/setup-light-d.png', '/tmp/audit/lead/setup4-dark-p.png']),

    t('C-run', 'Run page: cosmetics round 2 (Log plural, Details skills font, phone tab/filter width)',
      3, ['runs', 'polish'], 'M5', 'Run page `/projects/<slug>/runs/<id>` and the Runs tab', '1280/390, light/dark',
      "- [ ] Run › Log placement step says 'limits 1 CPUs, 256 MB; requests 0.1 CPUs' — '1 CPU' (the Live bar already says "
      "'1 CPU · 256 MB'); `packages/master/src/runs/service.ts:681`, `:683`.\n"
      "- [ ] Run › Details › Versions: the Skills value is in Inter, every other value mono, and it wraps at the hyphen "
      "('ui-' / 'testing@dec49f…'); DESIGN.md §6 ids/hashes always mono, no break inside name@hash; `packages/web/src/pages/runs/RunPage.tsx:690`.\n"
      '- [ ] Phone: the run tabs (Transcript · Live · Log · Artifacts · Details) and the runs status filter stop 10–160 px '
      'short of the content width under full-width cards (ragged edge); span the width with equal segments where they fit '
      '(DESIGN.md §4 Segmented: on phones full width only when the options split it evenly).',
      'See each item (DESIGN.md §4, §6).', 'per item',
      ["Log says '1 CPU'; Skills in mono without a break inside a name; phone run tabs aligned with the cards (e2e at 1280 and 390 px)"],
      ['/tmp/audit/live/light-d/run-dev-running-K9JQ97-log.png', '/tmp/audit/live/light-d/run-dev-running-K9JQ97-details.png',
       '/tmp/audit/live/dark-p/run-dev-running-K9JQ97-live.png'], kind='cosmetic'),

    t('C-inbox', 'Inbox: cosmetics (urgent rows without options on desktop, orange Got it on every health row, raw ISO time in stall items)',
      3, ['inbox', 'polish'], 'M5', 'Inbox `/inbox`', '1280/390, light/dark',
      "- [ ] At ≥ 768 px urgent items and approvals show the title only, while normal rows show 'A … default B …': the quick "
      'buttons that replace the line are phone-only, so the most urgent rows carry the least information '
      '(`packages/web/src/pages/InboxPage.tsx:818` vs `:847`; DESIGN.md §4 InboxCard).\n'
      "- [ ] Every health row has an accent-filled 'Got it': up to 5 orange buttons in one list (phone: three full-width "
      "orange bars + Approve + Update all). DESIGN.md §1/§4: orange only for the one primary action — make Got it secondary "
      'like the Dashboard card (`InboxPage.tsx:376`).\n'
      "- [ ] Stall item context: 'The scheduler pauses this project until 2026-12-03T13:07:35.222Z' — a human time "
      '(`packages/master/src/runs/stall.ts:115`, `:126`; DESIGN.md §6).',
      'See each item.', 'per item',
      ['Desktop urgent rows show their option line; Got it is secondary; stall text without ISO (e2e at 1280 and 390 px)'],
      ['/tmp/audit/a/ev-urgent-no-options.png', '/tmp/audit/a/chunks/dark-p-inbox-0.png', '/tmp/audit/a/ev-stall-iso.png'],
      kind='cosmetic'),

    t('C-accent', 'Native checkboxes and radios use the browser default blue instead of the accent (Prompt builder, MCP drawer, Git dialogs, Delete project, setup wizard)',
      3, ['polish', 'settings'], 'M5', 'Settings › Prompt builder, MCP drawer, Git dialogs, Delete project dialog, setup wizard step 4',
      '1280/390, light/dark',
      "- [ ] Prompt builder › Allowed actions ('Add dependencies', 'Change DB migrations', 'Start Docker containers'), the MCP "
      "edit drawer (Providers, default modes), Git dialogs and Delete project use blue native checkboxes; Notifications "
      "routing, Skills 'Enabled for' and the task form use the orange accent. Places: `McpDrawer.tsx:230/377/389/475`, "
      '`McpImport.tsx:89`, `GitSettings.tsx:273/449`, `DeleteProject.tsx:120`, `PromptBuilder.tsx:451`.\n'
      "- [ ] Setup wizard step 4: the selected git provider radio is blue.\n"
      '- [ ] A global `input[type=checkbox], input[type=radio] { accent-color: var(--ac) }` in `packages/web/src/styles.css` '
      'covers all (VM-426 fixes only the Environment dialog).',
      'One checkbox/radio style in the accent (DESIGN.md §2 --ac selection colour).', 'no global accent-color in styles.css',
      ['No native checkbox or radio renders in the browser default colour (e2e computed-style check at 1280 and 390 px)'],
      ['/tmp/audit/d/ev-checkbox-prompt-blue.png', '/tmp/audit/d/ev-checkbox-mcp-blue.png', '/tmp/audit/lead/setup4-dark-p.png'],
      kind='cosmetic'),
]
