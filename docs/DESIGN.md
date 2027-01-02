# VibeMachine — UI design

Mockups (Design canvas, private to the owner): https://claude.ai/artifact/QUNbKoWfYfghD1WSjuEKRk
Source of the mockups (static HTML per screen, useful as markup reference) was published from the canvas; this file
is the implementation contract for milestone M4 (React + Vite + Tailwind). Where the mockups and this file differ,
this file wins. All UI copy is English (owner decision); no i18n layer.

## 1. Look: "Graphite Signal"
Dense dev-tool UI. Graphite surfaces, one orange signal accent used only for the primary action, the active
nav/tab marker and counters that need the owner. Status colours carry meaning, never decoration. Inter for UI,
JetBrains Mono for identifiers, numbers, commands, paths, metrics. No gradients, no shadows except overlays,
1 px borders define structure. Dark is default; light is a full theme, not an afterthought.

## 2. Tokens
Expose as CSS custom properties on `.vm-dark` / `.vm-light` (root class chosen from user setting → `prefers-color-scheme`
→ dark) and map them in `tailwind.config` (`colors: { bg: 'var(--bg)', s1: 'var(--s1)', … }`). The theme control (the
sidebar's bottom menu, phone More) cycles System → Light → Dark; System follows an OS switch live, and `<meta name="theme-color">` takes
the shown theme's `--bg` (VM-2082).

| Token | Dark | Light | Use |
|---|---|---|---|
| `--bg` | `#0D0F12` | `#F5F6F8` | app background |
| `--s1` | `#14171C` | `#FFFFFF` | cards, sidebar, drawer, inputs |
| `--s2` | `#1A1E24` | `#F0F2F5` | buttons, tool-call rows, code blocks |
| `--s3` | `#232831` | `#E4E8EE` | active nav, tags, bar tracks, row dividers |
| `--bd` | `#2A303A` | `#D5DBE3` | borders |
| `--tx` | `#E7E9EC` | `#14171C` | primary text |
| `--tx2` | `#A9B1BD` | `#454D5A` | secondary text |
| `--tx3` | `#8B94A1` | `#5B6371` | labels, meta (passes 4.5:1 on s1) |
| `--ac` / `--acTx` | `#FF8C42` / `#1A0F05` | `#A5370A` / `#FFFFFF` | primary button, active tab underline, owner-action badges, blocked, approvals |
| `--ac2` | `#FFB07A` | `#832C0F` | accent hover / secondary orange (charts, focus ring) |
| `--blue` | `#6CB6FF` | `#0A56AC` | in progress, dev mode, info, all text links (also buttons that look like one; lint refuses orange ones, VM-2796) |
| `--yellow` | `#E9C46A` | `#755A00` | review, test mode, proposals, warm temperature |
| `--teal` | `#4FD1C5` | `#07636A` | verified, task-level provenance |
| `--green` | `#5BD47A` | `#16682D` | done, ok, healthy |
| `--red` | `#FF7B72` | `#A52822` | urgent, failed, limited, destructive |
| `--gray` | `#8B94A1` | `#5B6371` | backlog, idle, disconnected |
| `--addBg` / `--delBg` | green/red at 12 % | 10 % | diff lines |
| `--scrim` | `rgba(5,6,8,.62)` | `rgba(20,23,28,.38)` | dialog / palette backdrop |
| terminal surface | `#0B0D10` / text `#D7DBE0` | same | terminals and log viewers stay dark in both themes |

Tinted fills: `color-mix(in srgb, <colour> 15%, transparent)` behind text of that colour (pills). The light tones are
dark enough for 4.5:1 on such a tint over s1, bg and s2 (VM-2058); keep that when changing them.
Colour pairs that must be told apart (done/failed, ok/limited) also differ in lightness or carry an icon/word.

**Type** — Inter 400/500/600/650/700, JetBrains Mono 400/500/600 (both bundled self-hosted as variable woff2, decision 62).
H1 22/650 (page), H2 16/650 (section), H3 14/600 (panel), body 13/400 line-height 1.45 (phone 14),
mono 12, label 11/600 uppercase tracking .06em, micro 10/700 (provenance badge, rail badges).

**Spacing** — 4 px base: 4, 6, 8, 10, 12, 14, 16, 20, 24, 32. Page padding 24 (phone 12–16). Card padding 12–16.
**Radius** — 4 tags/badges, 6 buttons/inputs/tool rows, 8 cards (12 on phone), 999 pills.
**Sizes** — control height 32 (desktop) / 44–48 (phone, touch), nav item 34, rail item 40, top bar 58.

## 3. Layout and navigation
- **Shell**: left sidebar 232 px (logo, nav with **Controller** as its first entry, pinned project list) + main.
  Naming (VM-1599): the global controller reads **Controller** everywhere in the UI (menu, page, chat, inbox,
  notifications, settings); "Project controller" keeps its name; ids (`global_controller`, `controller:global`, the
  `global-controller` project) do not change. It is the first menu entry on desktop and the first row of the phone's
  More page.
  Projects (task 539): "Pinned" group (owner's order, drag or Alt+↑/↓ to reorder, dashed accent slot while dragging,
  context menu Pin/Unpin · Move up/down · Open board · Project settings), then "Recent" + "All projects (N)" (expands
  in place to the 10 most recently active projects + "More (N)" to the Projects page; expanded, the pinned group and
  that list are one area that alone scrolls, under a sticky toggle, VM-2155); rows =
  status dot, name, open-inbox badge, run mode, and a 28 px pin/unpin button over the right end on hover or keyboard
  focus (always shown, 36 px, on touch screens; VM-47). A touch long press opens the context menu (pinned rows: long
  press drags). The recent order is read once per page load, so opening projects never moves a row. The rail shows
  pinned projects as initials (12 px semibold, status dot bottom-right, name in the tooltip) below a short divider.
  The bottom is one row (VM-2740): a menu button ("VibeMachine 0.5.4", chevron) with About, Install app, Expert mode,
  Theme and Sign out, and the collapse icon button at its right end; the rail stacks the same two icons. On a window
  under 760 px tall with a mouse the rows are 28 px instead of 34 px, so at 640 px every entry and three projects show
  without scrolling.
  The sidebar collapses to a 56 px **icon rail** by the user's toggle — one remembered state (localStorage) for every
  page, default rail below 1100 px window width; pages never switch it themselves (that made the layout jump, owner
  2026-11-27, task 369). Fixed widths, no width animation, badges absolutely positioned, nav icons 18 px in both states. Below 768 px: no sidebar, **bottom tab bar** (Needs me ·N, Controller, Dashboard,
  Projects, More; Inbox and Nodes sit in More, VM-1720, VM-1752) with 52 px targets.
- **Nav items**: Needs me (badge = open owner actions, orange; first, VM-1752), Controller, Dashboard, Inbox (badge =
  open items, orange), Activity, Projects, Nodes, Accounts, Settings. Global search in the top bar (Ctrl K opens a command palette).
- **Project page** (header VM-2756): the project's name stands only in the top bar, with pencil and pin beside it
  (renaming happens there; the name keeps at least 160 px, the search field gives way and becomes an icon). Under it one
  row: the state pill (only when the project is not active), one status line, Needs you, Pause, "Run now ▾" (split
  button with mode choice). Then the tab bar: Controller (default) · Board · Runs (live count) · Workbench · Memory · Automation · Settings (VM-1440).
  Active tab = 2 px orange underline.
- **Wide screens** (task VM-386): every page's content is one centred column of at most **1240 px** (`mx-auto
  max-w-[1240px]`) — work surfaces (Board, Lanes, Runs, Activity, Usage, tables) and reading pages (Inbox, Search,
  Settings, the global and project controllers) alike, so the content edges never jump between pages. Inside the
  column, prose keeps a readable measure of its own (transcript messages and chat summaries at most 72ch); the
  project tab-bar divider ends at the column edges at every width. Below 1240 px plus the sidebar and padding the column simply
  fills the main area (1280/390 layouts unchanged). Full-height tools (Workbench, Chats, run transcript) follow their
  own layout. The run page fits 1280×800 (VM-1235): above it the project header is
  its one row like everywhere (VM-2756), and from `lg` the read-only banner sits at the top of the side column instead of above the transcript. From `lg` the
  run's `image` fact fills the rest of the first facts row (cut, the full reference in its title) and the steer
  composer's hint keeps one line (the note or the key hint, never both): the box keeps its room also with the red
  node-offline line in the header.
- Everything is reachable by URL (`/projects/:slug/board?task=SM-312`), drawers included.
- Live data via WS `/events`; new items fade in, never reorder under the cursor.

## 4. Components
| Component | Notes |
|---|---|
| `StatusPill` | task status (backlog gray, ready tx2, in progress blue, review yellow, verified teal, done green, blocked orange (accent), waiting tx2 + clock icon, cancelled tx3); also run status and node state |
| `ModePill` | mono text: dev blue, test yellow, merge teal, controller/chat gray |
| `ProvenanceBadge` | where a setting's value comes from, one word and colour on every settings page (`ui/Provenance.tsx`, VM-2794): **built-in** filled grey, **platform** grey outline, **this project** blue outline (mode yellow, task teal); titles and sentences take the word from `PROVENANCE_WORD`. A row carries it only when a layer changed the value (`ChangedBadge`, `showsSource`; VM-2882): no badge = built-in. The source of any value is one click on the label away, or in the title; chains name every layer |
| `Tag` | mono 11 px on s3 — labels, node labels; taints in orange text |
| `Button` | primary (orange, one per view), secondary, danger (outlined red), icon-only (needs aria-label) |
| `SplitButton` | "Run now ▾" → auto/dev/test/merge (one click each; VM-1841: research and design are task types of dev runs, no mode) + "Start a run…" (task VM-956: the start dialog below without a task — Mode select, a Task select filtered to the mode: review tasks for test, merge tasks for merge, every other ready task — research and design too — for dev, "Any" = the agent picks) |
| `Card` | s1 + 1 px border; selected = orange or tx3 border |
| `TaskCard` | key (mono), priority P0–P3 (red/orange/tx2/tx3), title, optional flag pill (blocked/waiting/rejected/owner review; in Review `merged 1a2b3c4` once merged), meta line (run, node, attempts, source: controller/agent/test/project:X, only when it is not the owner; VM-2751) |
| `TaskDrawer` | 380 px right drawer (VM-1017: desktop resizes it by dragging the left edge — a `separator`, arrow keys ±16 px, Home or double-click = 380 px — between 320 px and the window minus 240 px, at most 1200 px, the width remembered per browser; the header's ↗ "Open in a separate window" opens the standalone task page `/projects/<slug>/tasks/<KEY>`: the same content in a 960 px card under the Board tab with "← Board" and Edit, deep-linkable). **One order at every width and on the task page** (VM-2755, the phone drawer's of VM-1630): key + status, title, a row of chips with the facts that say something (priority, type, size other than M, lane, milestone, attempts above 0, cost, flags), one action row, description, acceptance, handoff (mono block), notes, assumptions, then 48 px rows that open in place: All fields, Runs, Commits, Inbox, Attachments, Dependencies, Subtasks. **All fields** leaves out values that are only the default; Run profile and Model override keep an Edit link. **Action row** (the phone drawer has its sticky bar instead): Start a run… in the accent, Mark done (in review **Done without test**, VM-3175, and Reject; Reopen for a done or cancelled task), then ⋯ with every other status move, Pause after this…, Undo my last change… (VM-2826: a preview of what it puts back, or who wrote since), Cancel task… (asks which task it duplicates, optional, and a note) and Delete task… in red; Verify asks "No browser check needed" with a reason in expert mode; a cancelled duplicate and its original link to each other under the title; a waiting follow-up says there "Waits until SH-1 is merged", with a link to what it waits for and who gets it then (VM-2827); the menu opens to the left where it would leave the panel, Escape closes only it. A set pause point shows below the row with Remove. The panel itself has no focus frame. **Start a run** (task VM-499, VM-956: a primary "▶ Start a run…" for a ready task — or one in review, which gets a test run — opening a small confirm dialog with the master's preview of that start: a Mode select (VM-956: auto, dev, test, merge, research, design; on a task preselected from it — "Design (from the task)" — and sent as `mode` only when changed) with the preview's mode pill + why, `provider · model · effort` (+ the model policy's reason when not the mode profile), Node select "Auto (<node>)" + the ready nodes (VM-956: each with its free memory for runs and "<mode> not allowed"; below it one line per node with the modes it takes and its memory — free of allocatable for runs, host RAM used), Lane badge + name or main stream; refusals in red in place; when only the allocatable requests are short, the owner gets a "Start anyway (overcommit)" checkbox (= `--force`) with a yellow line beside it naming the node and what is short, for that choice only (VM-2758); Model and Lane are left out until the preview knows them; on success a green "Dev run started. Open the run" note under the button. A task a run holds shows a bordered "Run on it" link (mode, status, the model where it fits) in its place; done/verified/cancelled and backlog/blocked/waiting tasks show nothing; a paused or archived project shows the button disabled with the reason beside it. The same entry sits in a "Run" section of the card ⋮ menu below "Move to" and in a ⋮ on List rows). **Attachments** (task VM-148: image thumbnails 3 per row opening the `Lightbox`, file chips with size and download, a remove button on the task's own files; a dashed paste/drop box with the file and photo pickers and "Attach n"; artifacts runs linked to the task listed below it per run). The board card shows a paperclip + count in its meta line when the task has attachments |
| `Lightbox` | the one full-screen picture viewer (VM-148, VM-3121): chat, task attachments, before/after shots, inbox (design screens, reports, evidence links), run artifacts. Near-opaque terminal-surface overlay; on top the name with `640 × 480 · 16 KB`, `2 / 5`, open original, download, close; below it − `100%` +, Fit, 100% and thumbnails (several pictures; not on low windows). Fit never enlarges; zoom from fit to 800 % at the pointer by wheel, trackpad or pinch, by double click/tap and the + − 0 1 keys; pixels stay sharp past 100 %. Zoomed in, dragging pans; else a finger's swipe, ‹ › and ←/→ change the picture. Esc, Back or a click beside the picture closes (Esc never reaches the drawer below) and focus returns to the picture. A picture that does not load says so and offers Download. Rows of windowed lists open it with `openPictures`, so it outlives its row |
| `Pictures` | pictures of one chat message (VM-3121): one = a plain preview; two or more = a carousel of 85 % wide slides (at most 420 px) with the next one peeking in, name · size · download under each, ‹ dots `1 / 4` › below (hidden when all fit), swipe and ←/→. The height is fixed (320 px, phones 240 px) so nothing moves while loading; pictures are never cropped; a click opens `Lightbox` on the whole set |
| `InboxCard` | type pill (urgent red / approval orange / question blue / proposal yellow / blocked orange / limit red), blocking pill, project, age, title, meta. Expanded: context block, **option buttons** (letter + label + hint; the recommended option, else the default, has the orange border and the closed card's ★ Recommended; a default that is another option a grey "default", in simple mode "if no answer"; a lone option has no letter and no heading), one note field with one help line, Discuss, Dismiss, the rest of the help behind "How answering works" in both modes, the thread once it has a message (VM-2759). In the list (VM-2760) a task's only item is one card whose first line is the task (key, title, status); the task row starts with the second item and has no count or age (a closed one shows its count). A closed digest or report is title and Open. After an answer Undo is in the card; the floating box shows only while the card is out of view, or for a bulk batch. Type chips show only with items or when chosen, the "Showing" line leaves the status out. Phones: the project is a sticky heading, stale items are cleared in the Filter and sort sheet |
| `ItemCard` | VM-2767 (owner decision 2026-12-23): the one card of an open inbox item, used by the Inbox list and Needs me — left edge in the type's tone (urgent red), `Pills` (type, urgent, blocking …, project · age), title, answer controls (`CardAnswers`). The Inbox makes its head the button that expands the card and adds Discuss; Needs me adds the project link, what the item blocks, **Open** (no arrow: it stays in the window), Show details beside Add note and "not in Accept all" on an item the button skips. A chat request on Needs me sits in the same frame (`CardFrame`), its window full width without a frame of its own. Needs me on phones: the project select and a Filter button (kinds in a sheet) in one row |
| `OwnerCheckCard` | `owner_task` items (task VM-139) in the inbox detail: one outlined box "Tested by the run: … / Left for you: … / Evidence: …" (artifacts as named links, VM-2813), then **Steps** as a numbered checklist (rows on s2, radius 6, checkbox + `n.` mono + wrapped text, 44 px rows on phones; "n of m checked — ticks stay in this browser"), then **Result**: Done — it works (accent, check icon) and Failed (outlined, x icon) side by side, a "What you saw" note (required for Failed: red border + alert when empty), Discuss / Dismiss. The tag reads "owner check"; the title is the task's own and its key stands once: in the group row, the card's first line, the Needs me "Blocks" line, or before the title of a lone open card. No one-tap quick options in the list for these items Under the title: the place and time (`Living-room box · about 4 min`) and, when set, "A run could not do it: …" (3 lines at most, whole in the box). Needs me gathers two or more open checks of one place in one frame (s2, radius 8, 12 on phones) headed by the place, "n checks in one session" and the added time; each card keeps its own answer. The Inbox shows place and time without the frame: it groups by project and task (VM-3124) |
| `HealthItem` | `health` items (task VM-145): red "system health" pill and chip with a 12–13 px heart-pulse icon; archived ones show a green "recovered after <duration>" pill or a gray bell-off "muted until <time>" pill instead of the status. Detail (VM-2759): the context, then one row without a heading: Got it (primary), "Mute for" with its period (1 hour / 4 hours / 1 day / 7 days), Discuss; fixes the check offers stand above it, what the buttons do is behind a fold; no answer field, no Dismiss. The check goes by its title, its key is a tooltip in expert mode. A closed item has **Mute this check** (while muted "Muted until …" and Unmute). Shell: a red pill in the top bar (heart-pulse + count + "health"; on phones the icon and count only, 44 px target) while health items are open, linking to `/inbox?type=health` |
| `ApprovalCard` | gate name, summary of what will happen, evidence (tests, run link), Approve (primary) / Reject — a click answers at once with the optional note (no separate Answer button, task VM-210) |
| `TranscriptMessage` | assistant text (13 px, max 72ch), owner bubble (s3, right aligned). Every message (assistant, owner, inbox thread) shows its send time `HH:mm:ss` (24 h, mono 11 px tx3) by its author line, the full date and time (`Sun, 29 November 2026, 22:43:16`) on hover (task VM-72) |
| `DayDivider` | centered 11 px tx3 label between 1 px `--bd` lines, before the first message and wherever the local day changes: Today · Yesterday · `22 March` (this year) · `25 December 2025` (older) |
| `ToolCallRow` | collapsed by default: status icon, tool name, one-line args (ellipsis), result summary (green/red), chevron; `vibem` calls use a orange diamond |
| `DiffBlock` | mono, hunk header tx3, add/del backgrounds, collapsible per file |
| `PromptRow` | first row of a run: "Prompt: harness dev v7 + rules + state + task · 9.8k tok", expandable |
| `ReadOnlyBanner` | blue tint + lock icon on runs; one sentence, Take over as its link (VM-2743) |
| `ResourceMeter` | label + 6 px bar + value (CPU blue, RAM teal, temperature green→yellow→red by threshold) |
| `Sparkline` / `BarChart` | simple bars, no axes clutter; legend chips |
| `Switch` | 34×20 toggle (checkbox semantics) — device expose/exclusive, MCP per mode |
| `ConfigTable` | rows of `SettingField` (task 547): human label + help icon, key mono tx3, the typed control inline, provenance badge, overridden value struck through, Reset / Undo |
| `ExplainPanel` | provenance chain global → project → mode → task with the effective value in orange |
| `KPI` | label, mono 24 px value, sub line |
| `Segmented` | on_limit policy (wait/fallback/ask), view toggles, small enums in forms and dialogs. **As wide as its options, never wider** (VM-249): inline, left-aligned with the field's other controls; a flex column or grid parent never stretches it with empty space after the last option (the component is `w-fit max-w-full`; do not give it or its wrapper `w-full`/`flex-1`). Height matches the controls beside it: 32 px on desktop (26 px segments), 48 px on phones (44 px touch segments). On phones it may span the full width only when its options split it evenly; labels that do not fit wrap inside their segment (or the field uses a select); one-line strips (`nowrap`) sit in a horizontally scrolling wrapper. A choice that saves at once passes `saving` during the save, never `disabled` (VM-2531: a disabled option loses the keyboard focus); a pick made meanwhile is sent after it. Checked on every screen by the sweeps in `e2e/screens-shell.spec.ts` |
| `ProjectsField` | The one way a form chooses projects (VM-2812: integrations, git providers, AI accounts, node mounts and variables, devices, secrets): `All projects \| Selected`, with Selected a search field that adds projects by name as removable tags; a secret has no "all". Names, never slugs. Nothing chosen reads "No project chosen: …" with what it means there; where the API stores all projects as an empty list the form cannot be saved like that |
| `CommandPalette` | Ctrl K: modal over a scrim. Without a query (VM-2771): "Actions" of the open project, else of the one opened last (verb + object, e.g. "Run now · SyncMusic"; Create task leads, so Enter starts nothing), up to 3 "Recent projects", then "Pages"; with one: "Jump to", "Actions", "Search results". × at the right of the field; ↑↓/↵/Tab/Esc hints in the footer, not on phones |
| `ProjectTabs` | **VM-1440 (design VM-1426, supersedes the VM-1144 More row):** compact project header (VM-2756) — a drain (pause after cycle) has a line of its own with Cancel drain, always in sight at every width (VM-3195) — one row under the top bar, which alone shows the name with rename and pin: the state pill when not active, `ProjectHeadline` (one status line with the most important fact: blocked, node unreachable, account limited, else "Dev run on SM-1 · 36 min of 4 h dev phase"; a click opens the scheduler line with its lanes, phase, review notes, pause points, limits, milestone and cycle; it closes with the section); **Needs you · N** (`NeedsYouButton`: inbox icon + this project's open inbox count → `/inbox?project=<slug>`, hidden at 0), Pause, Run now ▾ — then nine tabs (divider as wide as the content column). Slug, priority and repos are in Settings › General — Controller · Board · Runs · Gallery (VM-3126) · Builds (VM-3140; simple mode: once the project has one) · Workbench · Memory · Automation · Settings, no More. Phone: one sticky row (name, a non-active state pill, Needs you icon + count, Pause icon, Run ▾, ⋮ `ProjectMenu` with Rename / Pin / Copy slug), the status line on one row scrolling sideways, the tabs: ≤ 130 px below the banner. Old tab URLs redirect to the new homes (Board › Lanes / Milestones views, the Controller tab's chat list (VM-1444), Workbench › Containers, Settings › Repos, Automation sections, the global Inbox) and show a one-time `MovedToast`. Until VM-1442…1447 redraw them, the new homes show the earlier pages (below); Automation is redrawn (VM-1445, `Automation` below), Settings › Repos & Git (VM-1446) and Workbench › Containers (VM-1447: the fourth Workbench view). Earlier: tabs Controller · Board · Milestones · Lanes · Runs · Inbox · Chats · Workbench · Memory · Settings, then More ▾ with Containers · Repos · Automations · Runbooks (VM-1144) (Lanes, task VM-1014: every lane setting the CLI has — name, owned paths, preferred model and node with Save, strict order with its policy, wait for merge, the task order with drag and drop, add/remove tasks, Close lane… — the owner-set `workflow.max_dev_runs` with a link to Settings → Models, + Lane and the closed lanes on demand; the Board's "N of M parallel lanes (owner-set)" counter opens it, and an expanded lane on the Board collapses on a click outside the Lanes panel; Inbox, task VM-1027: the inbox page fixed to the items this project's runs, controller and jobs sent, an orange open count on the tab; workshops keep it behind More; Runbooks: runbooks are per project, SPEC §17, task VM-429; runbook rows since VM-1445 (were RunbookCards), the ask|auto policy only on a runbook with a schedule or trigger). Header and tabs stay on screen (task VM-71): one opaque sticky block at the top of the page's scroll area, the tab content scrolls beneath it (no second scroller; chat composers stay pinned at the bottom). Phone: the sticky part is one row — name (truncated), status pill, Pause/Resume icon button, Run now ▾ — plus the tab row; the meta line, rename/pin and the scheduler line sit below the tabs and scroll away |
| `th` | a header stands on the side of its cells (VM-2737): left by the base rule in `styles.css`, `text-right` on the `th` of a number column, `text-center` only over centred controls; no alignment class on `table`, `tr` or a shared header constant |
| `SortHeader` | sortable table headers (task VM-1015, `ui/sort.tsx`): a click on a header sorts by it, a second click reverses; an arrow beside the label (dim ↕ when the column is not the sort); `aria-sort` on table headers. The sort is in the URL (`?sort=status`, `?sort=-cost`; tables sharing a page take their own parameter: `asort` artifacts, `csort` containers). Default everywhere: time, newest first (no parameter); the runs list in simple mode also falls back to it for a `?sort=` by a column simple mode hides (VM-2604; expert mode applies it again). Status columns sort by meaning, not alphabet: running/starting/waiting/in progress → queued/ready/backlog → review → failed/stopped/cancelled → succeeded/done. Lists paged from the server sort the loaded rows. Project tables with it: Runs, the Board list, Containers, run Artifacts, Jobs (VM-1129). Card lists without a header row use `SortBar` (VM-1129): a small "Sort" row of the same buttons (`role=group` "Sort by", `data-sort` on each field, 44 px tall on phones) — Memory (created newest first; a search keeps its best-match order until a field is picked), History versions (time, actor, change), Jobs cards on phones (Milestones had one until VM-1443: its table sorts by plan order, progress or done by inside its groups). The Inbox keeps its sort select (most urgent first, VM-928) with By status / By type / By title added |
| `Gallery` | VM-3126, project tab and `/gallery` (all projects, expert mode's sidebar): type chips, a filter row (phone: name + Filters sheet), tiles 4:3 with the whole picture, name, source, tasks, age (phone: 2 columns); a sound spans two columns so its player has a seek bar (VM-3151). A picture opens the viewer, video and audio play in the tile, a PDF opens in a dialog. The tile's corner button picks a picture; with two picked a bar at the bottom opens `CompareView` over the window: side by side (`ImageCompare`, stacked on phones) or a slider (drag, arrow keys), older left, Swap |
| `Builds` | VM-3140, project tab: a card per package, channel chips when it has several, rows newest first (version, #number, channel, recommended / superseded by, tests; day, commit, size; file or image; where installed). The newest 5, the recommended and the linked build (`?build=`), then Show all. A row opens in place: notes, changes by task, commit, hash or digest, what the file says, installations, Download, Recommend…, Record installation…. `BuildLine` under a task's file that is a build: version, state, channel, commit, day, linked to the row |
| `SubTabs` | small pill tabs inside a page (Workbench Files/Terminal/Browser/Containers since VM-1447, prompt-builder modes dev/test/merge) |
| `SettingsSubNav` | 150–200 px vertical list for settings sections (global and project); active item s3 |
| `Dialog` | centered card on `--scrim` (dark `rgba(5,6,8,.62)`, light `rgba(20,23,28,.38)`), title + close, primary action bottom-right |
| `Drawer` | right panel on s1, 420 px (job logs 520 px, the task drawer resizable), the whole screen on phones; the frame is `DrawerFrame` (`ui/frames.tsx`): title 16/650, pills beside it, 32 px ✕ (44 on phones), a line below, a body that scrolls (VM-2741) |
| `Dialog` | one frame (`DialogFrame`, `ui/frames.tsx`, VM-2741): title 16/650, 32 px ✕ (44 on phones), a line below the title and above the buttons, which stay in view while the body scrolls. Sizes: `question` 420 px (up to two fields; from below on phones), `form` 600 px and `wide` 860 px (both fill a phone's screen) |
| Fields | classes from `ui/fields.ts` only (VM-2741): `INPUT` 36 px in forms, `BAR_INPUT` 32 px in toolbars and rows, 44 px on phones, `AREA`; fill s1, grey (s2) only when disabled |
| `TemplatePicker` | 3-column grid of template buttons (name + at most five words), on phones a select; selected = orange border, its full description once below (VM-2747) |
| `MilestoneTable` / `MilestoneRow` | VM-1443 (replaces `MilestoneCard`): grouped dense table (Current → Open, work left → Nothing left, check acceptance → Done) of 44 px rows — key, name + status line, `StackedProgress` (6 px, done green, verified teal, review yellow, in progress blue, blocked orange) with done/total, done by, status or **Check…**, chevron — expanding in place to acceptance + Tasks / Details / Check acceptance…; see **Board › Milestones** |
| `SegmentedProgress` | 10 px bar split by status colours (milestones, test reports) |
| `ChatList` / `ChatItem` | list of manual chats (title over up to two lines and a draft dot, under it state and age; the model is in the open chat only, VM-2766); "New chat" dialog (below, Chats; the provider starts at Default: the project's own provider and model, VM-2613). **VM-1444:** in a product's Controller tab a 248 px list — the Controller item pinned first, then "Chats N" with New, the open one on s2 (`?chat=<id>`; none = the controller); phones: `ChatSwitcher`, a select of the same list ("Controller · N chats") with a square New button above the conversation. A workshop's Chat tab keeps its 300 px right column |
| `MemoryItem` / `MarkdownViewer` | list rows (key, title, superseded pill) + rendered markdown (h1/h2, code, pre, lists) with tags/tasks and export line |
| `RepoCard` | (VM-1446: a row that opens in place, see Settings › Repos & Git) name, role pill (workspace orange, code blue, reference gray), read-only pill, key/value grid (remote, path, branches, agent branch, push allow green / deny red, integration segmented direct/PR, mirrors per node) |
| `FileList` / `DiffFile` | changed files with status letter (A green, M teal, D red) and +n; diff card with inline review comment |
| `ChecksSummary` | per-suite pass/fail/skip lines (mono), used on PR review and run artifacts |
| `ArtifactThumb` / `Gallery` | checker-placeholder thumbnails with a mono label (name · viewport), large selected preview, "Compare with run #…" |
| `TestReport` | junit summary: totals, segmented bar, per-suite table, failing test block (red outline, message, filed task link) |
| `BrowserFrame` | agent-activity banner (orange tint: "Agent is driving · action", Take control / Hand back), browser tabs, back/forward/reload, URL bar, quick-links select, Screenshot, live viewport; footer with stream fps, profile, idle timeout |
| `FileTree` | mono rows indented 14 px per level, status letter at the right, selected s3; search field on top (names + content) |
| `CodeViewer` | header (path, modified pill, language · lines · size, Open in chat, Download), line numbers, changed lines tinted orange 10 %, syntax: keywords orange, strings green, functions blue, comments tx3 |
| `ImageCompare` | toolbar (Fit, 100 %, zoom −/+, Compare side by side), two checkerboard panes with ref labels; the newer pane has an orange border |
| `TerminalTabs` / `Terminal` | tabs with status dot and `root` pill for root shells; terminal surface is always dark (`#0B0D10`, text `#D7DBE0`) in both themes; reconnect banner (orange tint, spinner, Retry now); status bar (worktree, cols×rows, shortcuts) |
| `ExtraKeyRow` | phone terminal: two rows of 44 px keys (Esc, Tab, Ctrl (toggle, orange when held), Alt, \|, ~, /, arrows, PgUp/PgDn, Paste) above the system keyboard; where the browser gives no clipboard (plain HTTP, refused, no text) Paste opens a dialog that says why, with a field to paste into (VM-2999) |
| `ActivityRow` | one row from a 560 px container: time, colour square, type as a word (from 768 px; the raw type is the tooltip), project, text, actor (mono; the owner and the system only in the time's tooltip), link (open/diff/undo); narrower the parts stack — grouped by day (VM-2748) |
| `SearchResult` | type pill + title (phone: two lines) + meta, snippet with `<mark>` (orange 28 % tint) unless the title contains it, matching labels as tags (VM-2765) |
| `ProposalCard` | controller proposal: orange border, key/value grid (goal, template, milestones, placement, cost), questions with defaults, Approve & create / Adjust / Discard |
| `TrustedNetworkRow` | CIDR (mono), label, state pill, remove; add row with CIDR + label |
| `OrderedList` | drag handle ⋮⋮, position number, item, state pill (account pool on Accounts) |
| `McpRow` | name + kind pill (preinstalled gray, custom blue; a built-in server has none, VM-2801), transport, per-node status (✓/✕), tools count (allowed), est. tokens coloured by cost (tx2 / yellow / red) — these three only once a server was checked, until then one line "Not checked yet · Check all" —, modes, enable switch |
| `SecretPicker` | select showing `{{secret:NAME}}` references; detected secrets in imports get an orange notice "moved to vault" |
| `PromptOption` | row: label, provenance badge, control (switch / segmented / number); optional "enforced by runtime" gray pill |
| `PromptBlock` | preview block: mono text with 3 px left border in provenance colour, header "## name · layer · tokens"; dynamic context blocks use a dashed teal border |
| `VersionRow` | version (mono, bold), description, actor · time, Diff/Revert |
| `SkillItem` / `SplitEditor` | skill rows with kind pill (built-in gray, custom blue, override orange); editor = rendered preview or raw SKILL.md (frontmatter keys orange) at full width, switched by Preview \| File, file chips, "Enabled for" checkboxes |
| `JobRow` | kind tag, title, scope, status pill (queued gray, running blue, succeeded green, failed red, cancelled gray), progress bar + message, start, Logs/Cancel/Retry. The name keeps the free space (≥ 200 px); attempts (`2/3`) stand beside the pill only when a job was tried more than once; the short id is in the name's hover title; a list under 900 px wide shows the phone cards (VM-2774) |
| `LogViewer` | dark mono log panel (same surface as Terminal), latest line marked with an orange cursor |
| `RuleCard` | automation: name, last-result pill, enable switch, WHEN / IF / THEN clauses as bordered chips (keyword in orange micro caps) |
| `UndoPreview` | actor + range selects, checklist of changes (kind tag, text, time), conflict notice (yellow tint), "Undo n changes" |
| `ResourceStack` | 12 px bar: total = track, allocatable = dashed edge, requested = orange 45 %, used = teal; editable numeric cells (reserve, allocatable, per-run max) |
| `GpuRow` | id + model/driver, expose switch, share segmented (exclusive / shared · max N), VRAM stack, assigned run |
| `ContainerTable` | grouped rows (group header on s2: kind label + count); columns name + ref, node, image, state pill, uptime, CPU/RAM mini meters (44 px, blue/teal), ports (preview links), created_by tag, row actions logs / term / stop·restart / ✕ (24 px buttons); orphaned rows: 3 px accent left edge + 8 % accent tint |
| `MiniMeter` | 44×5 px inline bar before a mono value, used in dense tables |
| `ImageLineage` | "base → image" in mono with an accent arrow, `current` pill, digest, node, size, last used, rebuild/delete |
| `PrunePreview` | "Clean up…" dialog (VM-1019): kinds + an age select (Any age / older than 1, 7, 30, 90 days), Preview, then a checklist of containers/images/volumes (all ticked; each with its reason and an image's size), "n of m items selected, frees ≈ X GB" + Select all/none, "Remove n selected items" (danger) runs the job for the ticked objects only and lists what was removed or failed |
| `RunControlBar` | toolbar on s1, one row on desktop: Pause/Resume, time limit with −30/+30, time ran, one Stop… (danger) with the run header's dialog (Finish and stop, Stop gracefully, Kill now); the CPU and RAM limits are in the Resources card (VM-2807) |
| `Composer` | every chat-style message box (controllers, chats, steer, takeover; task VM-70): one rounded box on s2 (1 px `--bd`, radius 8). Top: auto-growing textarea without its own border (max 40 % of the viewport). Toolbar inside the box under the text: left — borderless icon buttons attach file (paperclip) and add image, then context chips (mono 11 px on s1, e.g. `context 118k / 150k`, yellow past 80 %; hidden on phones); right — the model · effort chip, then a 32 px square send icon button (paper plane, accent fill, disabled at 40 % while empty, sending or the session starts; 44 px on phones). Focus ring on the box (accent border + 1 px accent ring), not on the textarea. Hint centered under the box, 11 px tx3: optional note · send keys · "paste or drop images and files". Attachment thumbnails sit inside the box above the text; a dragged file shows the "Drop to attach" overlay over the whole composer. Slash commands (task VM-80): `/` at the start opens `SlashMenu` above the box — a listbox on s1 (1 px `--bd`, radius 8, overlay shadow, max 320 px / 45 % of the viewport, scrolls), one row per command: `/name` mono 12 px tx, argument hint mono 11 px tx3 (hidden on phones), description tx2 truncated, an `agent` tag (mono 10 px, outlined) for the session's own commands; the active row on s3, unavailable rows at 55 % with the reason after the description; 40 px rows on phones. Results are `SystemLines` at the end of the chat: dashed 1 px `--bd` box (red for errors), header `/cmd · only you see this` mono 11 px tx3, body 12 px tx2 Drafts (task VM-83): the typed text (localStorage `vm-draft:<target>`, saved 300 ms after typing, on page hide and on leaving) and pending attachments (IndexedDB `vibem-drafts`) come back after a tab switch or a reload; a successful send clears them, a failed one keeps them; older than 30 days pruned; signing out clears all; `Make main chat` swaps the drafts of the two chats with their conversations (VM-2527). Pending request windows (text, form with its files, questions, plan, the reason of a rejection; VM-2653) keep what was typed or picked the same way under `request:<id>` until they are resolved; secret and login windows keep nothing. A 6 px accent "draft" dot follows the Controller / Chats tab label and the chat's title in the chat list while an unsent draft waits there |
| `SteerInput` | `Composer` with accent border also without focus, label "Steer · send a note to the running agent", hint "delivered at the next turn — no takeover", Send note |
| `SteerEvent` | transcript item: accent 1 px border + 3 px left edge, 8 % accent tint, mono header "owner · steer · time", note text |
| `ProcessTree` | mono table: pid (tx3), indented command (14 px per level, ellipsis), CPU % (yellow when hot), RSS, runtime, kill (small danger button); root process has no kill |
| `PortRow` | `:port process (purpose)` + Open preview button (tunnel link) or `internal` tag |
| `SetupStepper` | horizontal steps: number circle (done = green tint + check, current = accent fill) + label; phone uses 28×4 px progress dashes + "n / 4" |
| `ToolPick` | catalog row for selection: checkbox, name, ★ recommended pill, description, source tag (npm/nix/mcp), size; grouped by category on s2 header rows; running size total |
| `SessionsTable` | device + "this device" pill, IP, last activity, expiry, Sign out; "Sign out all others" danger action |
| `DangerBanner` | global full-width `--red` bar under the top bar: warning icon, bold label, what is on + remaining time, white "Turn off now" |
| `SignOutFailedBanner` | red-tinted bar under the top bar after a failed Sign out: the reason, "You are still signed in on this device.", Try again and dismiss; unsent drafts stay until the session ends |
| `Switch` (danger) | red when on (`--red` track, white knob); only inside the Danger zone |
| `RevealOnce` | accent-bordered box "Copy it now — shown once" with the secret value, Copy and dismiss |
| `CapabilityBadge` | outlined micro badge (repos, scoped tokens, PRs, webhooks); missing = dashed, struck through, tx3 |
| `KeyBox` | public key / fingerprint in a mono box with Copy and Rotate |
| `KnownHostRow` | host + pinned/"key changed" pill, fingerprint(s), Accept (when pending, accent row) and Revoke |
| `RevisionChip` | bordered mono chip "nixpkgs <channel> · <commit> · <date>" next to Update… |
| `NodeStatusDots` | 9 px dots per node with short node name: green converged, blue installing, red failed |
| `VersionMatrix` | tool × node versions; outdated yellow, missing "—", policy select per row, pin source |
| `RunbookCard` | title, Run now (secondary: in the Workshop Send is the only main button, VM-2763), schedule / trigger in words, policy segmented ask/auto (only when scheduled, VM-429), last run line once it ran; cards size to their content |
| `SummaryStrip` | s2 box above a chat: "Where we left off" label + summary of the last session |
| `LaneBadge` | micro caps badge "lane A" in the lane colour (blue, teal; lanes C, D: a deeper tone of the same hues with an outlined badge; gray = main stream only) |
| `LaneCard` | 3 px top border in lane colour, badge, name, live run pill, owned-path chips (`PathChip`, mono outlined), justification, Close lane |
| `LaneLimit` | "n of max lanes in use" as plain grey text on Board › Lanes; on the board part of the lanes chip "Lanes 3 of 8" (VM-2751). Never the accent colour for the limit itself |
| `CommandBlock` | dark terminal-surface code block with a Copy button in the corner |
| `JoinProgress` | checklist rows (✓ green / ● blue running / ○ pending) with timestamps; nested per-tool progress bars |
| `AccountNodeMatrix` | accounts × nodes; cell = state pill + meta line + optional action (Re-login), accent tint while logging in |
| `DeviceCode` | verification URL row (Copy/Open), large spaced mono code in a dashed accent box, waiting spinner + expiry countdown |
| `ChannelCard` | notification channel: name, test state pill, enable switch, fields, Send test |
| `RoutingTable` | events × channels checkboxes with urgency pill, digest and quiet-hours bypass columns |
| `DnsCheckResult` | ✓ / ✕ / – rows with explanation and right-aligned detail or fix link |
| `TestConnection` | **VM-2186, the Test connection pattern** (`ui/TestConnection.tsx`, results in `ui/connectionTest.ts`): a bordered block in a setup dialog — what the test does, a "Test connection" button (the caller may name it: "Test access", "Check now"), then the result: a ✓ green / ✕ red line and the checks as pills; a failed check the entity's **role** needs is red with its reason as text (phones have no hover), one no role needs is gray. `warnings` of a passing test (VM-3176: an unreachable clone address) follow the green line in yellow with a triangle and keep the dialog open after a save unless the draft's test showed them; the integration card shows them until a test no longer does. A result belongs to the form it ran for: an edit after it says "Changed since the last test: test again." See the pattern under §6 |

Icons: inline stroke SVG (1.8 stroke, round caps), 18 px in the sidebar and the rail alike (task 369; the mockups mix 16/18), 14 px in buttons; lucide-react is fine as source.
No emoji in UI.

## 5. Screens (artboards)
- **Dashboard** (`Main`): KPI row (live runs — the Live runs card's count, with the slots in use, waiting runs, runs on
  offline nodes and sessions under it —, open questions, tasks today, tokens today); left column: live run
  cards (project, mode, task, node, account·model, tokens, commits, progress vs `max_run_minutes`, last tool line)
  and activity feed; right column: "Needs you" (top 3 inbox), nodes meters, accounts 5 h window bars. A run on
  an offline node carries a red "node offline" pill; what that means stands once, at the node's cause in the Status
  card. Every card links its full list the same way: blue with an arrow, "All nodes ›" (VM-2748).
- **Inbox desktop** (`Inbox`): header counters + view chips (Open/Answered/Archive), type chips + project filter;
  two panes: list (440 px) and detail (context, options, text answer, Answer/Discuss/Snooze, note where the answer
  goes). **One click on an option answers** (task VM-210, like one tap on phones), with the note typed before it;
  approvals show only Approve / Reject (no Answer button; the note hint says "Approve or Reject sends it with your
  note", Enter is a new line there). Answer stays only for a free-text answer (a note without an option, Enter sends
  it) and for an option that needs a text first (agent decision Change, design Request changes: picked, then sent).
  The option buttons are disabled while the answer is pending; errors show under them. Rows act in place where no answer is needed: open health items have **Got it**; open `node`
  (info) items have a gray edge, their options as buttons (primary first, e.g. "Update all") and **Resolve**
  (task VM-488) — full-width halves on phones.
- **Inbox phone** (`InboxPhone`): mobile-first — urgent card expanded with full-width 48 px option buttons, approval
  card with two equal buttons, compact rows for the rest; bottom tab bar. One tap answers.
- **Dashboard until the first run** (VM-2817): "Get to the first run" is the first card, over the full width. Done steps
  have a green tick, hints wrap, and the next step has the only primary button of the page: the accounts and nodes cards
  stay away while they are empty, and so do the tiles (and the phone's line) while all of them are 0.
- **Dashboard phone** (`DashPhone`): owner-action card first, then runs, nodes, limits.
- **Dashboard while it loads** (VM-2739): grey rows until the reads of the cards answered (at most 4 s), then the Status
  card and all cards appear together; a card that came alone pushed those below it away.
- **Project · Controller** (`Controller`): pinned chat (header shows scope, model, context usage `118k / 150k` and
  "Fresh context" button). *Implemented (task VM-76):* the header is one slim **status bar** that stays on screen
  (sticky below the project header, the transcript scrolls under it; controller, global controller and manual chats):
  scope, state badge (what the next message does is its tooltip), chat branch, context meter (bar + `118k / 150k`,
  yellow from 80 %), the stats as live dot + cost opening a "Session stats" popover, the filters as a segmented
  control (a select when the chat card is narrower than 56 rem — container queries, so the chats page with its list
  beside it gets the select too), the requests button and one ⋯ menu in words at every width and in both modes
  (VM-2766: Sleep, Compact, Fresh context, Expand all tool calls, the Controller chat's Rename / Make main / Close, End
  chat; under them model, context and stats); the model stays in the composer (VM-70). Phones: badge, filter select,
  requests and ⋯, the context only from 80 % or past the threshold; the Controller page and a project's
  Controller tab have no title row there (the chat select or the top bar names the chat, VM-2927), and a star alone marks the main chat; a node offline is a red line of its
  own below the bar on cards narrower than 36 rem (a pill in the bar on wider ones), and state chips of the composer
  ("2 queued") never shrink — the model chip gives way (VM-286); tool calls collapsed; controller results summarised as task lists with status pills;
  composer with @task mentions; right panel: milestone progress, live run, counters, latest ADRs.
- **Project · Board** (`Board`): `BoardToolbar`, one row (VM-1441, design VM-1426): view switch Kanban · List ·
  Lanes · Milestones, search, **Filters ·N** (`FiltersButton`: a popover — a sheet above the tab bar on phones — with
  the milestone, cycle (VM-1647: "Cycle 14", `?cycle=14`, shown once a task belongs to a work cycle), source, mode,
  type and label selects and the chips "Blocked / waiting ·N" and "Cancelled", Clear
  filters), the task count, **View** (board settings) popover, + Task; the search keeps at least 180 px (VM-2746): below
  1280 px the count goes, below 900 px Filters and View are icon buttons, then the row wraps; under it one chip row: the lanes as one "Lanes 3 of 8
  ▾" chip while a lane is open (below) and the active filters as removable `FilterChips` ("Milestone: M5 ×", Clear
  filters); with neither there is no row. Phones: a full-width view switch, then search (count inside) with icon buttons Filters,
  Board, +; the column switch replaces the column headers; the first card at ~440 px with the scheduler banner.
  Earlier: the filter selects on a second row (behind a Filters toggle on phones). Drawer open on SM-312. Kanban since
  task 535 (supersedes the artboard's seven columns with horizontal scroll):
  - **Columns** (default set): **To do** = ready cards, then a "Not ready yet (backlog) ·N" divider (tooltip "Agents
    only take Ready tasks") with the backlog cards below it, dimmed until hovered · **In progress** (blocked/waiting
    cards stay here with their badge; the "Blocked / waiting" chip narrows the board to them; cards **waiting for the
    owner** — `waiting` on an open inbox item, e.g. a `wait-owner` "Owner check" — go below the working cards under a
    yellow "Waiting for you ·N" divider, task VM-339) · **Review** (verified
    cards stay here with a green `verified` badge; VM-1647: every review card says whether its work reached the merge
    branch — green `merged 1a2b3c4` (newest repo merge, `+N` more repos); before the merge no mark, VM-2751) · **Done** (the last 7 days by done time, at most the newest 100 ("Newest done · N of M", VM-3078), VM-1441: "Done in the last 7 days · 41 of
    1263 · Show all 1263" / "Show the last 7 days"; earlier the latest 10). Cancelled appears as a last column only with the Cancelled chip. The **Classic** set (Board settings) shows
    one column per status — backlog, ready, in progress, review, verified, done, blocked, waiting.
  - **Waiting for you** (task VM-339): a card waiting for the owner has a yellow tint and left border (`--yellow`
    at 10 % over the card, readable in both themes; not the backlog's dimming) and a note line under its meta: inbox
    icon, the item's kind and first step ("Owner check: Run scripts/host-it.sh …", at most 2 lines, 1 in compact) and
    the wait's age ("waiting 14 h"); the note links to the inbox item (`/inbox?item=<id>`, Done / Failed there). Cards
    waiting on a cross-project request and blocked cards keep their look. Classic and List show the same tint and
    note; phones the same order and note.
  - **Fit the screen**: columns share the width (`flex 1 1 200px`, min 200 px, wrap to a second row instead of
    scrolling sideways — no horizontal scroll at ≥ 1280 px with the four default columns); each column scrolls on its
    own (max height = viewport − header/toolbar) under a sticky 40 px header (colour dot, name, count, "N ready" on To
    do, collapse `«`). A collapsed column is a 44 px strip (expand `»`, dot, count, vertical name) and still accepts
    drops. Board settings: Columns Simple/Classic, Cards Comfortable/Compact (compact = one-line title, flags inline, no
    meta line), "Expand N collapsed columns". Column set, density and collapsed columns are remembered
    per browser (localStorage `vm-board`).
  - **Phone** (≤ 767 px): one column at a time; a segmented switcher (40 px, label + count per column) above it opens
    the first column with cards by default; collapse is off.
  - **Moving cards** (each move = the one legal status action, as in the drawer; illegal moves are refused before any
    request and the reason shows as a red line above the board for a few seconds): pointer drag — the card lifts into
    a preview that follows the pointer (shadow, 1.5° tilt, accent ring) while the original stays at 40 %; legal zones
    get a dashed accent outline, the zone under the pointer an accent fill and a dashed insertion slot, refused zones
    fade to 50 % with the reason as tooltip; the whole column takes a card, beside its zones
    the nearest one gets it (VM-2723); columns and the page auto-scroll near their edges; Esc cancels. Touch:
    long-press (350 ms) starts the drag, an earlier move scrolls as usual; on phones the switcher tabs are drop
    targets. Keyboard: a focused card moves with Alt+←/→ (previous/next column) and Alt+↑/↓ (across the To do
    divider) and keeps focus. Every card has a ⋮ "Move to…" menu listing only the legal destinations (any status,
    e.g. verified, blocked with the note prompt, cancelled). Dropping backlog cards above the divider reopens them
    (ready); there is no owner action back to the backlog, so dropping a ready card below it is refused.
  - **List: several tasks at once** (VM-2825, `TaskBulkBar`): a check box per row, Shift for a range, and one in the
    header for all shown tasks (the filter applies). A bar at the bottom of the list has the count, "Select all N
    shown", Status, Priority, Milestone and Cancel tasks…, in expert mode also Lane, Labels… and Delete…. Status offers
    what a selected task can move to, without Blocked (each needs its own note). Cancel and Delete ask first and name the
    number. Afterwards the bar says how many changed and lists the refused tasks by reason; those stay selected. Undo
    sets priority, milestone, labels and status back for tasks nobody changed since; deleted tasks, lanes and a status
    only a run gives have none. A lane takes all its new tasks or none of them. A changed filter keeps what is still visible and says how many left. Esc clears the
    selection. Phones: a long press starts it, then a tap ticks a row; the bar sits above the tab bar, the menus are
    sheets. Without the right to change tasks the actions are off with the reason.
  - The whole card opens the drawer (click, Enter/Space); the ⋮ menu and other nested controls keep their own
    behaviour and never start a drag. Lanes (task 114) stay a swimlane view of their own.
- **Run** (`Run`): heading = the first task's key and title (a link to it, at most two lines), "+N more", the run id
  small behind it; without a task the mode in words ("Controller session", VM-2743). One task is not repeated in a side
  card, an offline node is said by the pill and the red line under the facts only (phones: by the status strip only), and the transcript toolbar holds no
  counts besides the chips'. Mode + status pills, Terminal / Takeover (primary) / Stop (danger); meta line (node,
  account, model+effort, image digest, tokens in/out/cache); time bar; read-only banner; transcript; right panel:
  task, agent todo list, branches per repo, devices.
- **Nodes** (`Nodes`): table (node with a `master` pill on the master, state, CPU with temp/throttle, RAM, runs, labels·taints, version; below a 1100 px window or 900 px of list width cards, two side by side from 768 px on, VM-2788); detail of
  the selected node: Cordon/Drain/Update, CPU sparkline, capacity inputs, work windows; devices table with
  expose/exclusive switches, protect select, lock owner; system disk is locked (never exposable). Below the list:
  machines being added, then **Join tokens** (task VM-186): unused tokens with name, created, expiry (an expired one as
  a gray pill), Revoke… with a confirmation dialog; the secret is never shown again; empty state points at Add node.
- **Accounts** (`Accounts`): pool table in priority order (drag handle), state, 5 h and weekly bars with reset times,
  nodes where logged in, allowed projects, tokens today; on-limit policy card (segmented + fallback details);
  14-day stacked bars claude/codex.
- **Project · Settings** (`Settings`): sub-nav (General, Modes & models, Limits & budget, Placement, MCP, Prompts,
  Gates, Secrets, Danger zone); config table with provenance and overrides; explain panel; MCP × mode switch matrix;
  sticky Save with change count.
- **Tokens** (`Tokens`): both themes side by side — surfaces, accents, status pills, provenance, mode pills,
  buttons, type scale.

Navigation added with the second batch (applies to all screens; the first batch's mockups predate it): the global
rail/sidebar is Controller · Dashboard · Inbox · Projects · Gallery (VM-3126) · Nodes · Integrations · Pipelines · Usage · Settings (VM-1599);
project tabs gain **Workbench** and **Automations** (`ProjectTabs`). The 56 px rail is the user's choice (task 369).
Since task VM-1006 Activity, Jobs and History & undo are one entry, **Activity · Jobs · History**, in the sidebar
below Usage (VM-2740; in More on phones), opening one page with the three as tabs: `/activity`, `/activity/jobs`,
`/activity/history`. The old `/jobs` and `/history` links redirect to their tab with their query and hash; the command
palette still jumps to Activity, Jobs and History by name.

- **Projects** (`Projects`): one row with the status chips (All, the chosen one and those with a project), sort and New; table
  (name + key · prio, the status only when it is not active; current task, milestone bar, last run with mode, result and
  age on one line, tokens today, the ⋯ menu at the right end, a bottom sheet on phones; VM-2753). **New project dialog**
  (Tweak `dialog`): name field with live slug ("folder and repos are created automatically · rename any time"),
  optional `TemplatePicker` (generic, node-ts, python-uv, rust, android, docs-only, then the owner's custom templates;
  tiles, a select on phones; task VM-776, VM-2747), hint to describe it to the
  global controller instead, Create project. Expert mode: **More options** holds the key prefix, filled with the one
  the master would take; a taken or invalid one is refused at the field (VM-2819).
- **Projects phone** (`ProjectsPhone`): status chips, one card per project (name, status, tokens, current task,
  milestone bar), "+ New" in the header, bottom tab bar ("More" leads to Jobs/Settings).
- **Board › Milestones** (`Milestones`; VM-1443, design VM-1426 artboard 05; no Milestones tab, `/milestones`
  redirects here, an old `?view=graph` to `?graph=1`): one toolbar row — the Board's view switch (full width on
  phones), "Search milestones" (key or title), **+ Milestone** (icon only on phones); below it Sort `Segmented` **Plan
  order** (default) · Progress · Done by (`?msort=progress|due`) and the **Dependency graph** button (`?graph=1`, "Back
  to the table" there). `MilestoneTable`: one s1 card with a header row (Key · Milestone · Progress · Done by · Status,
  desktop only) and s2 group rows with a count — **Current** (the first open milestone in plan order with work left;
  orange 6 % tint and a 3 px orange left edge) → **Open, work left** ("plan order · drag to reorder": pointer drag
  or Alt+↑/↓ within the group, renumbering the plan; off while sorted otherwise or searching) → **Nothing left —
  check acceptance** (open, every counted task done; the first three, "show n more") → **Done** (collapsed; the header
  toggles it). `MilestoneRow` (44 px on desktop; key · name over one status line, e.g. "2 review · 1 in progress · 10
  to do · pace 21/day", "nothing left · acceptance not checked", "no tasks yet", "done · checked 2 h ago" · a 6 px
  `StackedProgress` bar with done/total · the "done by" range "≈ 10–12 Dec" from the forecast below
  (another year is named: "≈ 30 Dec – 2 Jan 2027", by the month over 90 days ahead: "≈ Jun 2027 – Jan 2028"), "—" without one ·
  status: the `current` pill, **Check…** on a nothing-left row, else the status pill · a chevron). Phones: key · name ·
  chevron, the bar on a second line; Done by and Status hidden. From 768 to 899 px: one line with the bar, Done by and
  Status hidden too, the name on up to two lines (VM-2749). A click on the line (or the chevron) expands the row
  in place: the acceptance criteria (✓ once checked), the check meta, **Tasks · n open** (the Board filtered by the
  milestone), **Details** (the milestone drawer `?m=M1`: progress, Pause after this, acceptance with Check acceptance…,
  tasks, edit, delete) and **Check acceptance…**. The current row starts expanded. `CheckDialog` "Check M2
  acceptance": the criteria, an optional note, Cancel · Record failure (clears the check) · Record pass (sets it; the
  milestone is done once its tasks are). A line under the table counts tasks without a milestone (→ the Board).
  Earlier (VM-1016/1129, replaced): cards sorted by progress with finished ones last, a sort row, move arrows in plan
  order and a "Hide finished" switch. VM-1023: the forecast — the milestone's own pace over 14 days, else the
  project's; the range from the 7- and 28-day paces — now feeds the Done by cell and the status line's pace. The
  dependency graph (`DependencyGraph`): tasks with dependencies in columns by depth, arrows dependency → dependent,
  critical path (longest chain of unfinished tasks) with orange borders and thick arrows, blocked chains (a blocked or
  waiting task and what waits on it) red; milestone select, "Show done" switch, a node opens the task drawer; the
  graph scrolls sideways in its own box on phones.
- **Chats** (`Chats`; since VM-1444 inside the Controller tab of a product, `ChatList` above): left `ChatList` with the "New chat · <project>" dialog (VM-2770: first message with the
  cursor in it and attachments, then provider, model, effort and node in one row — in simple mode closed under "More
  options" —, one line about the chat's branch, Start chat; the Controller's "New chat · Controller" has the same order:
  message, title, one line, Start chat); right: chat header (title, provider ·
  model pill, branch pill, node · tokens, Open in Workbench, Merge changes), transcript with collapsed tool calls,
  `Composer` with the session's model · effort chip in its toolbar (the model is chosen in New chat; no per-message
  model select yet).
- **Memory** (`Memory`): left full-text search + kind chips (State, Decisions, Facts, Run summaries, Notes) and
  `MemoryItem` list (superseded entries struck through with a pill, not greyed); right `MarkdownViewer` for the ADR with History /
  Supersede / Edit, tags + linked tasks, export path and "Export now". VM-1018: the kind chips (All, State,
  Decisions, Facts, Summaries, Notes) toggle each kind, kept in the URL (`?kinds=`); without a choice the page opens
  with State, Decisions and Facts; a search without a choice covers every kind. VM-2764: two rows above the list —
  search and **+ New** (primary), then the chips with **More** at the end (Superseded, Stale, Due for review, Sort,
  Export now; an accent border and a count say what is on in it). Until an entry is opened the right half shows the
  project state (1024 px and wider). Phones keep search, kind select and ⋮ in one row.
- **Settings › Repos & Git** (`Repos`, VM-1446, design VM-1426 artboard 08; was the Repos tab and Settings › Git;
  `?section=git` opens it): "Repositories n" with + Add repo, the git-provider line (URL, machine account, token
  state, Re-issue token), then one row per repo in a card — name with its role, read-only and hosting pills
  (`generic` only in the opened row); remote (wrapping); "default → merge target · path" (one branch when both are
  equal, the path only when it differs from the name); "direct · n mirrors"; a list under 640 px stacks the row: name
  and pills, the remote on one line (whole in the opened row), the branches (VM-2793); Edit, Remove (not on the workspace repo) and a
  chevron that opens the row in place (`?repo=<name>[,…]` opens rows from a link) with the run-branch pattern,
  credential, push rules (edited in the Edit dialog's "What runs may push", expert mode, with an example branch), the integration segmented `direct | pull request` with issue sync, the **Repository settings** of its git host (VM-3192: the values; "not supported" and "not shown" with
  the reason; "Edit settings…" opens a dialog in three steps: edit, the difference before anything is sent, the result
  of each setting; making a repo public is a red button under a warning; CI permissions, CI variables, CI secrets and
  rulesets are folded groups of the dialog (VM-3198): a variable is changed, removed or added in its row, a secret is
  chosen from the vault by name and shown only as set, not set or replaced, a ruleset is switched active / only reports
  / off or imported from a JSON file, and its difference is one line per rule), and the mirrors; in expert mode a yellow
  note when a rule of the git provider refuses the merges of runs (VM-2839; every rule: "Branch rules at the provider" in
  the Edit dialog). Below: reviews, in expert mode with a switch `From VibeMachine | All` (VM-2839: every pull request or
  issue of a repo, open or closed, 20 per page; an entry opens its text, checks and comments with "Comment" and "Make a
  task of it…"), in expert mode a **CI** card per own repo (VM-2838: branch filter, runs with workflow, branch, commit, result
  pill, duration and provider link; a run opens its jobs, a job its log at the first error; "Run workflow…"; one line
  instead where the provider has no CI; `?ci_repo=<name>&ci=<branch>` from task and run pages), the SSH deploy key and
  the **Commit identity** card.
- **PR review** (`PRReview`): breadcrumb project / task / PR #, status pills (awaiting review, checks passed);
  title + branch line; three panes: `FileList`, diff with an inline draft comment, right column with
  `ChecksSummary` (from the test run), artifact thumbnails, acceptance checklist, review comment, **Approve & merge**
  (primary) / **Request changes**; note that requested changes go back to the task as notes.
- **Run · Artifacts** (`RunArtifacts`): run header + run tabs (Transcript · Artifacts · Usage & versions);
  `TestReport` card, artifacts table (name, kind, size, retention, open), screenshots `Gallery` with a large
  selected preview and "Compare with run #…" (opens `ImageCompare`).
- **Transcript tool groups** (VM-51): two or more consecutive tool calls form one row `▸ ✓ 7 tool calls  Bash ×4,
  Read ×2, Edit  12 s` (spinner + the running call's summary on a second line while live, red ✕ and `n failed` when a
  call failed); collapsed by default, open when a call failed; open it lists the usual tool rows. Chip "Expand all tool
  calls" beside the filters (remembered in localStorage). Collapsed calls stay in the DOM as `hidden="until-found"`.
- **Run · Log** (`RunLog.tsx`, VM-55; no mockup): the run's system log as one card "System log" with Download (text);
  one row per step — start time `HH:MM:SS` (mono, tooltip full time), status dot (green ok, red failed, yellow warn,
  blue pulsing while running, gray info), step name + state, the one-line detail (own line on phones), duration
  right-aligned; a step's output as a collapsed "Output (n lines)" (open for a failed step; mono, wrapped, max 18 rem
  high) and its fix hint on a yellow tint. Default tab of a failed run. The runs list expands a failed run (chevron in
  the status cell; "Why it failed" under the card on phones) to the failed step, its error lines and the hint.
  VM-1648: per-task merges show as `Merge` rows naming the task ("VM-12: <branch> (workspace) merged into develop"),
  and the Branches card (and, for phones, the Details tab's Tasks card) lists "Merged per task": key, repo → merge
  branch, short sha (green), changed files · when.
- **Project · Runs** (`RunsPage.tsx`, VM-2757): filter row (All · Live · Succeeded · Failed · Stopped, mode, count), the
  runs, then the statistics cards. A row starts with the task's title in normal text; mode, lane and run id stand in
  grey under it. Below 1024 px cards; a table that would get wider than its card (measured)
  leaves out Model, Tasks and Tokens, so it never scrolls sideways; the one it is sorted by stays (VM-2987).
- **Project · Runs · Work cycle** (`CycleMetrics.tsx`, VM-1649, proposal VM-1592 §7/§8; no Insights page exists, so
  it sits below the list on the Runs tab, not for workshops): one card "Work cycle · last 7 days", collapsed to a summary
  line (per-task merge conflict rate — run-end before per-task merges —, review → verified median, cycle time) with a
  chevron; open, a label | value list (one column on phones) of run-end and per-task merges, fallback merge tasks,
  review → verified, cycle time, dev runs, gate sessions, hot files and footprint precision/recall. Measures not
  recorded yet say "not recorded yet", empty spreads "—".
- **Workbench · Browser** (`WbBrowser`): `SubTabs` Files/Terminal/Browser/Containers (VM-1447: the design's order, Files
  the default; Containers is the former Containers tab, VM-1440, with its "Containers unknown" state for a node that
  cannot report, as Files has `NoReadyNode`), session select (run-shared or project
  browser), node + memory line, "Pop out beside run"; `BrowserFrame` with the agent-activity banner and **Take
  control** (becomes **Hand back** while the owner drives); the agent's target element is outlined in orange with an
  "agent" tag in the live view.
  Without a session one box: *Open browser* once a node is ready, else the node that is down with Open node (VM-2769).
  *Implemented (task 166, VM-2809):* one bar: "Agent activity" (live runs of the project that may use the browser) or
  "You are driving", the node's name (browser, memory, profile, idle timeout and screencast behind an info icon), Take
  control / Hand back, Full screen (a phone shows the page at its real size there; a tap on the page opens it),
  Screenshot (an artifact of the project's running run, else a download) and ⋯ with Another browser and Close browser;
  tabs (titles refresh every 5 s, close, + new tab), back / forward / reload, URL bar. The page takes the room left in
  the window, never more (`useFitHeight`, as the terminal). CDP screencast through the master's proxy, view-only until the owner takes control (clicks, wheel, keys, paste forwarded). Deviations: no
  outline of the agent's target element (CDP does not say which element an agent acts on), no "Pop out beside run",
  no Quick links (they listed environment URLs, removed with environments by VM-991).
- **Workbench · Files** (`WbFiles`): repo + ref selects (worktree of a live run with "n uncommitted" pill, branches,
  commits), Diff vs main (a pressed switch; one block per changed file with Open, over 300 lines closed behind "Show
  30,000 lines"; the tree beside it marks the diff's files, deleted ones too, and jumps to their blocks, below 1024 px
  a select does; VM-2810); `FileTree` with search; `CodeViewer`; below it the image state: `ImageCompare` of two
  screenshots side by side (before/after). Markdown, PDF and binary files use the same header pattern.
- **Workbench · Terminal** (`WbTerminal`): `TerminalTabs` (workspace · node · runtime, run read-only, node shell with
  `root` pill), terminal in the **reconnecting** state (banner keeps the scrollback promise), right card "New
  terminal" (kind workspace/run/node, node, environment docker/host, worktree) with the read-only/takeover and
  audit notes.
  *Implemented (task 483):* tabs (status dot green = writable, yellow = read-only; ✕ closes), xterm.js on the dark
  surface (loaded only on this tab), reconnect banner with Retry now (the node replays the scrollback), read-only
  banner for runs not taken over, search (Ctrl+Shift+F), copy (Ctrl+Shift+C), status bar (container, cols×rows,
  connection pill, in the dark theme's tones in both themes); the terminal fills the room left in the window. The "New
  terminal" card shows while no terminal is open, then it is a dialog behind "+ New terminal" beside the tabs
  (VM-2809); one line under *Where* explains only the chosen target, the button follows the fields and a missing node is
  said under it (VM-2769); it offers live runs and the project's running containers (workspace and node kinds come
  with tasks 481/482). Run page and container rows link here with the target preselected.
- **Terminal phone** (`TerminalPhone`): back + title + connection pill, session chips, terminal, `ExtraKeyRow`,
  system keyboard area.
- **Activity** (`Activity`): live pill; project / actor / time-range selects; type chips (Tasks, Runs, Tests, Inbox,
  Limits, Nodes, Config & prompts, Deployments, Integrations, Automations, Jobs; Deployments = pipeline events, VM-1239);
  `ActivityRow`s grouped by day with contextual links (config rows link to History with "undo", pipeline rows to their
  pipeline run, integration rows to their Integrations tab); failed runs, jobs and pipelines are red; Load older (cursor
  pagination).
- **Search + palette** (`Search`): large query field with count + latency, type tabs with counts, `SearchResult`
  list with highlighted snippets, filter card (projects, date). `CommandPalette` overlay (Tweak `palette`).
- **Controller** (the global controller, `GlobalController`; VM-1599): Controller layout with scope `controller:global`; example
  `ProposalCard` for a new project (goal, template, milestones, placement incl. a not-yet-exposed USB device, cost
  vs weekly window, questions with defaults); right panel: projects with mode/status pills, counters (inbox, runs,
  jobs, week), node memory bars, scope note.
- **Login** (`Login`, `LoginPhone`): centered card (logo, "Sign in", reason "outside a trusted network", password,
  inline error with remaining attempts, keep-signed-in checkbox, primary button); footer with the client IP and the
  trusted networks that sign in automatically; a folded "Forgot the password?" with the commands for Docker and
  standalone (VM-2880, static text). Phone: 48 px field, 50 px button, keyboard-friendly.
- **Settings · General** (`GlobalSettings`): `SettingsSubNav` (General, Models & policy, Limits & budgets, MCP,
  Skills, Prompt builder, Notifications, Network & security, Git provider, Secrets, Templates, Backups, API tokens,
  Updates); cards Time (owner timezone, quiet hours, digest, pause auto-resolve during quiet hours), Trusted networks
  (`TrustedNetworkRow`s + add row, trusted proxies line), Account priority (read-only list, VM-1728); Save with change count and a
  pointer to History.
- **Settings · Permissions** (task VM-901, no mockup; global `/settings/permissions` and a project's
  `?section=permissions`): an intro card (owner-only pill, the red danger warning, a legend: allow green / ask yellow /
  deny muted, ● set in this layer, ○ set on the platform, a yellow border = differs from the built-in value, ⚠ dangerous)
  with a toolbar (Matrix | Sources | Changed from default, role select, capability filter, Apply preset…). It opens on
  Changed from default when something differs, with the changed cells to edit in place, else (or with kept unsaved
  edits) on Matrix (VM-2881). Desktop with all roles: a table of capability rows grouped by catalog group × eight narrow
  role columns (46 px cells, short heads with the full role as title, "n chg." per column); one role (and always on
  phones, except in the diff): a list with full-width labels and a cell per row. An unchanged cell is plain text that
  becomes a select on a click or Enter and text again when left as it was; a changed or pending one is a bordered,
  semibold select. Where columns are cut off (768 px) a fade at the right and a line above the table say that more roles
  follow (`ScrollX` with `cue="top"`). Pending edits get an accent border and a sticky bar (n unsaved, Discard, Save). Dialogs:
  "Grant dangerous capabilities?" (grants, expiry select) and "Apply a preset" (role, preset radios with their
  descriptions, the warning and expiry for Full).
- **Integrations · add button** (VM-2784): one per tab, right of the intro line (below it on a phone), always primary,
  named after what it adds (`Add git provider`, `Add registry`, `Add channel`, `Add AI account`, `Add tracker`,
  `Add deploy target`, `Add secret store`, `Add MCP server`); other actions go into the ⋮ menu beside it. AI and MCP ask
  for the kind in the dialog's first step. The git form shows the fields of the chosen sign-in and folds the rest under
  "More options" (open when it holds a stored value or a problem).
- **Integrations · Notifications** (VM-2800): Web push, then the channels that are set up as cards (events routed to it,
  Check = sign-in and abilities, Send test = one real message; disabled while the channel is off), then one line
  "Add a channel:" with a button per kind that opens the Add dialog on it. A kind that is not set up has no row.
- **Integrations · Git** (VM-2789): one card with the providers and the button "Test a remote" (a dialog). A click on a
  row opens its details: abilities, webhooks and polling, Test; "Make default for new projects" is in its ⋮ menu. Below
  it two folds, "Commit author and polling" and "Limits" (not in simple mode; a `?setting=` link opens the fold of its
  key). SSH host keys show only when there are any, Explain only under a clicked key.
- **Settings · MCP** (`MCP`): Add MCP server, ⋮ with Import JSON / Check all; table of `McpRow`s (built-in `vibem-mcp`,
  preinstalled servers, a custom http server); inline **Import JSON** panel (pasted snippet, secret-detected notice,
  "Move secret & import"); **edit drawer**: name, scope, providers, transport segmented stdio/http/sse (stdio shows
  install kind/package/version, command, args, env instead of URL/headers), URL, headers with `SecretPicker`, tool
  allowlist chips, default modes, check result with tools exposed and tokens per session, Delete / Save; a built-in server
  shows its command, package and version as text and only the fields that can be changed (VM-2801).
- **Prompt builder** (`PromptBuilder`, project Settings): mode `SubTabs` dev/test/merge/research tasks/design tasks (VM-262; VM-1841: the research and design
  harnesses are named as task types, their write paths link to Settings › Task types), provenance legend,
  Discard / Save as vN; left: option groups (Testing, Allowed actions, Session) of `PromptOption`s and "Additional
  instructions" per layer (global, project, mode); right: live preview of `PromptBlock`s with total tokens and the
  dynamic budget, context-provider block (memory, repo map, code search tokens), `VersionRow` list with Diff/Revert.
- **Settings · Skills** (`Skills`): kind chips (All, Built-in, Custom, Overrides), `SkillItem` list, `SplitEditor`
  for the selected skill (override of a built-in: Reset to built-in, Diff vs built-in, Save vN), enabled-for modes.
  *Implemented (task 148):* the same panel in Settings (built-ins + global skills; a global override hides its built-in)
  and Project › Settings › Skills (what the project resolves); built-ins are read-only with "Override globally" /
  "Override in <project>"; "Enabled for" covers all five session modes and writes `skills.<mode>` of that layer;
  version history links to History (revert there). Deviations: the editable SKILL.md is a plain textarea (frontmatter
  keys are orange only in the read-only view), no "Upload folder" (extra files are added one by one with "+ file").
  *VM-2792:* a skill opens on its preview at full width; `Preview | File` switches, and Edit, a new skill, a fresh
  override and kept unsaved text open the file. Below 1024 px the list and the skill are two views: a tap opens the
  skill, "All skills" or the browser's Back returns to the list where it was left.
- **Jobs** (`Jobs`, `JobsPhone`): status and kind chips; table of `JobRow`s; logs `Drawer` with progress, step
  message, `LogViewer`, Cancel / Download log and the retry/backoff note. Phone: running job card expanded (Logs /
  Cancel), failed job card (Logs / Retry), compact rows for the rest.
- **Usage** (no mockup, task VM-309): range chips (24 hours · 7 days · 30 days) and a project select in one row; four
  `Kpi` tiles (2×2 on the phone); one single-series bar chart (`--blue`, 4 px rounded tops, 2 px gaps, hover readout
  above the plot, start/middle/end labels) switched between Cost and Tokens. Each table stands on the page once
  (VM-2777): "Where the money goes" (chips Projects · Models · Accounts · Tasks · Modes · Lanes · Milestones, then All ·
  Worker runs · Controllers and chats; a bar table — the phone keeps name, cost, share and change) and one "Most
  expensive runs" list. When the previous period has no data the line under the period says so once, and the changes and
  the Change column are left out; a "new" group is grey, never red. A single node takes the whole width; Run ends sits
  under Per day. Simple mode has a short Breakdown by project and "Most expensive tasks" instead.
- **Automation** (project tab, VM-1445, design VM-1426 artboard 07; replaces the Pipelines, Automations and Runbooks
  tabs): four `AutomationSection`s — Pipelines, Rules ("2 · this project", From template, + Rule), Schedules ("2 ·
  times in UTC", + Schedule), Runbooks — each a header (title, count, its add buttons, all secondary) over a card of
  `AutomationRow`s: icon, name + summary (description / action / first prompt line), trigger (pipeline triggers · n
  steps · approval; a rule's and a schedule's in words, "after a dev run succeeded", "every day at 03:00", the raw form
  in the tooltip and the editor (VM-2761); runbook schedules, device trigger or "on demand only"), last (last run / execution / next fire), then a switch (rules, schedules) or Run (pipelines: Run… opens the
  run dialog; schedules and runbooks: Run now) and ⋮ (pipelines: Edit / Test… / Runs / Delete…; rules and schedules:
  Edit… / Delete…; runbooks: Edit… / Schedule… / Delete…). A failure or a runbook's inputs, needs, expectation and its
  ask first | auto switch sit on a small line under the row. A pipeline row opens the pipeline on a click (task 534
  pattern). All names look the same (no blue, no mono) and are cut with dots, the full name in the tooltip; the last
  and the action column have fixed widths (176, 132 px), so the columns of all sections line up. Below 1024 px (1280 px
  beside the settings menu) trigger and last stand on a second line; phones stack them, Run is a 44 px icon button
  (VM-2761). Empty sections are one line with their example (Schedules: with + Schedule). At 1280 a section switch All ·
  Pipelines n · Rules n · Schedules n · Runbooks n (`?section=`) shows one; phones list all and drop it. The page ends
  with "Execution log: N today · all in Activity →"; the old tabs' URLs land on the section anchors (`#rules`,
  `#runbooks`, `automation/pipelines/…`). Settings › Automations and `/pipelines` use the same rows (with the full
  execution log; the global Pipeline button stays primary); a workshop's Runbooks tab too (+ Runbook primary).
  Dialogs (VM-2768): a rule's When is a select of readable events with condition rows (field *is* value), a schedule's
  When is every day / weekday / week / month at a time; the raw events and conditions or the cron expression are the
  last choice, and what the selects cannot show opens there. Priority and the hourly limit sit under More. A missing
  field is named once it was left or after the first try to save (`useFormProblems`, `FormMessage`), never on opening.
  Environments left with VM-991: deploys are pipelines.
- **History & undo** (`History`): entity-type + project selects (skills and pipelines: one list, global and projects'
  own; VM-2541); version list of the selected entity; diff between
  two versions with actor/time/event id and **Revert to vN** (creates a new version); `UndoPreview` card for "undo by
  actor / time range" — conflicting later owner edits stay unchecked with a yellow notice.
- **Node detail** (VM-220 design, approved 2026-12-02, `docs/design/proposals/VM-220/`; built by VM-221: header, tabs at
  `/nodes/:id/<tab>`, Overview, state banners — VM-362; the regrouped Settings tab — VM-363; no Terminals tab, the node
  page has no terminals function): `NodeHeader`
  (status dot + name + status pill; facts line arch · cores, RAM, GPU or "no GPU", runtimes, run user, agent version ·
  protocol, heartbeat; Diagnose, Cordon/Uncordon (Cancel drain while it drains, VM-3195), Drain…, ⋮ rename/remove; below 1024 px the buttons have a row of their
  own; Cordon acts at once, Drain… asks; VM-2786) over `NodeTabs` Overview · Resources · Runs
  · Devices & GPUs · Terminals · Settings · System (counts, an attention dot). Overview = `StatTile`s Health / Load /
  Runs / Updates, Live `MeterRow`s, active runs, pending updates, self-test, placement summary (only what is set). Settings = section
  index + search, sections Capacity & reserve, Per-run limits, Concurrency, Placement, Runtime & isolation, Disk &
  cleanup, Health & thermal, Maintenance, Mounts & env; as built (VM-363, reworked by VM-2787): one section at a time, chosen in the
  menu (`?section=`; a chip row on phones), and a search over all of them. `SettingRow` is one line: name with a `?`,
  a field of fixed width, the unit; narrow cards wrap the field below the name. The `?` holds description, default,
  range, key and what it applies to. An empty field shows the default in force (built in or measured on the machine) as
  its placeholder; only a value that is not the default says so (`set here`, with Reset). Numbers, text, switches and
  choices are staged: changed rows orange with the old value, the save bar names the changes of every section and what
  they apply to, Save sends one patch. Only lists have a dialog (pencil); labels, taints and work windows are inline
  tags. **Reset section** (only when something in it is set) lists what returns to its default. The Cordon / drain row says where the actions are (header
  buttons when the page offers them, else the CLI), never "above" without buttons. States as `StateBanner`s: unreachable
  (red, with what to do; last-known values grey at a contrast of at least 4.5 to 1; a cordon held until the node is back
  shows a second pill `cordoned` and Uncordon; a lost connection alone is not repeated by the Problems card and the
  self-test, VM-2786), cordoned (yellow, Drain…/Uncordon), provisioning (blue, link to the session).
- **Node detail · Resources** (`NodeResources`): node header (arch/cores/RAM/GPU tag, runtimes, `run_user: root`
  pill, Cordon/Drain) + node tabs (Overview, Resources, Devices & GPUs, Runs, Terminals, Settings); legend; a table (VM-2799)
  with one row per resource (CPU, Memory, Disk, PIDs; its unit beside the name, a `ResourceStack` bar below it) and the
  columns Total, Reserve, Allocatable, Requested, Used, Per-run max: right-aligned text, memory and disk in GB with one
  decimal, bold when set on the node. Nothing is edited here: **Edit in Settings** opens the Settings tab. In a narrow
  card each row is a block with its numbers three by three. Full width, history charts two side by side from 1024 px;
  GPU table (`GpuRow`) with the VRAM enforcement note. The disk row lists what fills the disk, and its **Free disk
  space…** (VM-2822) opens a dialog that runs the dry run first: the items by step with sizes, then "Delete N items,
  about X"; expert mode can set the target size. The node's disk problem links to it (`?free=disk`) and the
  self-test's disk check opens it; a node that is not connected shows the button disabled with the reason.

## 6. Behaviour rules
- Phone width 390 px: no horizontal page scroll; tables and kanban scroll inside their own box.
- Touch targets ≥ 44 px on phone; focus rings visible (2 px `--ac` outline, offset 2).
- Windows contrast themes (`forced-colors`, VM-2694) drop every background: a shape drawn with one only (switch, bar, meter,
  legend swatch, dot) gets its outline from the rule at the end of `styles.css`; a new one is an empty `span`/`div` sized in
  percent, with an inline background or `rounded-full`, or gets a rule there.
- Modals (dialogs, sheets, modal drawers, the phone task drawer; `ui/useModal.ts`, VM-2052): focus moves in when one
  opens, Tab and Shift+Tab stay inside, the page behind is `inert`, Escape closes only the top one, and focus returns
  to the control that opened it (the menu's button when the opener was a menu item).
- Back (the phone's button or gesture, the browser's) closes what lies on top, a dialog, sheet or menu, and the page
  stays (`ui/backClose.ts`, VM-2715): `useModal(root, { onBack })`, menus `useBackCloses(open, close)`. A drawer with an
  address (`?task=`) gives no `onBack`; the router closes it.
- Letter and digit shortcuts (Ctrl K, the inbox keys) read `shortcutKey(e)` (`ui/shortcutKey.ts`, VM-2623), never
  `e.key` alone: on a layout without Latin letters the key's position counts.
- Back and Forward open a page where it was left (`ui/backScroll.ts`, VM-2612): the shell keeps `#main`'s scroll offset
  per history entry and puts it back once the page is tall enough, unless the owner scrolls first.
- Closing a form with unsaved input (Escape, Back, a click beside it, ✕, Cancel) asks "Discard …?" first: Keep editing /
  Discard; an untouched form closes at once (`useDiscardGuard`, `pages/DiscardGuard.tsx`; New/Edit task, VM-2529).
- A long form scrolls between its header and its bottom row (Cancel, the main button), which stay in view; an error of
  the send shows right above the bottom row. Fields most entries leave alone sit under a closed "More fields" that
  counts what is set in it: "More fields · 2 set" (New/Edit task, VM-2745; New project keeps its bottom row too, VM-2747).
- Numbers, ids, paths, commands, token counts always mono.
- Entity values are links (VM-2156): a node, account, project, task, run, milestone, pipeline, job, inbox item, … shown
  anywhere (cards, detail views, table cells) renders through `EntityLink` (`ui/EntityLink.tsx`): a real href to its
  page with a quiet dotted underline that firms up on hover; a deleted or unknown one is plain text. Inside a clickable
  row the link keeps its own click (the row forwards only clicks on its empty space). A guard test counts bare entity
  names per file (`ui/entity-links-baseline.json`, only goes down).
- Relative times ("12 min") with absolute time in `title`. They go on while a page stays open: `AppRoutes` renders again
  every 30 s and when the tab is shown again (VM-2704), so a query key never holds the bare time.
- Destructive actions (Stop run, Drain, Delete) confirm in a dialog naming the object.
- **Test connection** (VM-2186, research VM-2178): every setup that connects to something outside (integrations of all
  tabs, accounts, repos and New project, MCP servers; pipeline targets next) follows the same three steps with the
  `TestConnection` block and the `ConnectionResult` shape:
  1. **Test before save**: a Test button in the dialog tests the draft (integrations: `POST /integrations/test`,
     nothing stored; an edit without a new credential tests with the stored one) where an API for a draft test exists.
  2. **Save anyway**: a failed test of the current draft turns the primary button into "Add anyway" / "Save anyway"
     (never a block: a node not connected yet or a token minted later are legitimate half-ready setups).
  3. **Test after save**: the stored entity is tested right away (integration test, the account's free check, repo
     access, the MCP check on the connected nodes; New project tests its existing repository before it creates the
     project instead, with "Create anyway", VM-2185). A pass closes the dialog as before; a failure stays in view — the
     dialog turns into "<name> added" with the result and Done — unless the owner already chose "… anyway".
  A test passes only when the capabilities the roles need are there, not when the service merely answers
  (`ROLE_CAPABILITIES`: git → push and merge, notify → send, registry → pull and push, tracker → issues.read); other missing scopes are named
  but do not fail it. "No node connected" is not a failure of the entity: it stays "not checked". A test that
  could not tell (`not_tested`, VM-2703: no test for the provider, or a deploy target only a node may reach) shows its
  reason in gray with a ⊖, keeps the plain Add / Save, closes the dialog and leaves the card at "not checked".
- Empty states say what will appear and offer the one next action (e.g. Inbox empty: "Agents need nothing from you
  right now").
- While a list is empty and no filter is set (VM-2742), only the view switch (or the status that leads to other items)
  and the message show: search, filters, sort, counters and statistics come with the first item. The message holds the
  button that adds it (`EmptyState` › `action`), and the toolbar then has none. A whole empty page or tab is an
  `EmptyState` card; an empty section inside a page is one grey line, with its button, in the section's card.
- Skeletons for loading; errors inline with retry. A page or its main list loads as grey blocks in the size of its content
  (`ui/Skeleton.tsx`: `Skeleton` for lists and cards, `BoardSkeleton`; VM-2815), never as the word "Loading…" alone; a
  section inside a card that already stands keeps one grey line. What is known shows at once: a project page has its
  title, way back and tabs from the start (from the projects list, else the slug stands in for the name), a node page its
  way back and tabs.
- A failed read has one look (VM-2738): `LoadError` / `QueryLoadError`, "Could not load the nodes: <reason> Retry", inside
  the card it belongs to. When all reads of a page failed, `PageReads` says it once at the top instead of once per card.
  A value whose read has no answer is `…` (in the Projects table a grey bar, VM-2753) while loading and a dash with the reason in its title after an error, never
  "none" or 0.

## Palette rule (owner 2026-11-24)
Orange is the brand/accent family; **no purple or violet anywhere** (tokens, charts, illustrations). Orange = "needs you / primary"; in a chat only a card with an open question or decision has the orange frame and tint, while tables, charts, files, watched runs and follow-ups have the normal border, and the requests badge counts only what waits for the owner (armed follow-ups alone: grey; VM-2762); status colours stay distinguishable by hue and lightness (blue, yellow, teal, green, red, gray).


## Account colours (task VM-348)
Each account has a colour from a fixed palette of 64 (`Account.color` = the index; tokens in
`packages/web/src/ui/accountColors.tsx`, generated once by `scripts/account-palette.mjs`). OKLCH: 16 hues outside
260°–350° (no indigo, violet, purple or magenta, per the palette rule) × 4 lightness/chroma steps. Index `i` takes step
`⌊i / 16⌋` and hue `(i × 7) mod 16`, so consecutive indices are far apart in hue. One colour serves both themes: its
luminance sits in 0.145–0.245, which keeps ≥ 3:1 against `--bg`, `--s1` and `--s2` of the light and the dark theme
(dot, bar) and ≥ 4.5:1 for black or white text on it (`accountTextOn`, chips). A unit test checks every colour.
- Shown **beside the name, never alone**: `AccountLabel` = an 8 px dot + the name. Uses: Accounts (row and card, logins
  matrix), the 5 h / weekly bars (always the account colour; the percentage turns yellow from 70 %, red from 90 %, so a bar's
  colour never means two things), Dashboard accounts card (bars) and
  live run cards, runs list and run page (account), Usage › Breakdown › Accounts, the account pickers in settings.
- A new account takes the first index no other account uses (all taken: the least used); the owner picks another in
  the account's Edit dialog (one square with "Change" beside the name, VM-2802; it opens the 8 × 8 swatch radio group in
  a popover: arrow keys move, a click picks and closes; a dot marks colours other accounts use) or
  with `vibem account set <a> --color <n>`.
## Containers tab (SPEC §17.28, added 2026-11-25, drawn: `Containers`)
Drawn as a project tab (`ProjectTabs` gains **Containers** after Workbench): summary line (counts, image/volume
disk), node filter chips, **Prune…** (primary); `ContainerTable` grouped by kind with group header rows; the orphaned
test-stack row has an accent left edge, 8 % accent tint and the pill "orphaned · auto-stop in 2h"; `ImageLineage`
table (base → project image, current pill, digest, node, size, last used, rebuild/delete) and Volumes table (kind tag,
size, last used). `PrunePreview` dialog via Tweak `prune`. The node page "Docker" variant was not drawn: reuse the same
table filtered by node plus an "Unmanaged" read-only group (no row actions, gray pill "unmanaged").
As built (VM-2808): **Clean up…** is an ordinary button (it deletes). One line per container: Name is the readable part
first (a run's task, linked to the run; a compose service, then its stack; never a kind the group title says) with the
full name and creator on hover; Image is the last part and tag (`vibemachine-run:0.5.4`); State is a dot and the time
(`42 min`, `exited (1) · 12 min`), the health only when not healthy; Ports the first one, "+n". Row actions: **Logs**,
**Terminal**, and a ⋯ menu in words (Details, Restart…, Stop…, Remove…); red only in the menu and the question after
it. Details (VM-2849, expert mode; the only entry of an unmanaged container) shows how it was started, with Docker's data
in a fold; values that look like secrets are hidden in both.
Project → Containers: grouped table by kind (run, test stack, browser, terminal, MCP install) with
node, image, state pill, uptime, CPU/RAM meters, ports, created_by; row actions logs / terminal / stop / restart /
remove; orphaned rows flagged with the accent. Below: Images (lineage base → project image, digest, size, last used,
rebuild / delete) and Volumes (kind, size, last used). Node page gets the same in a "Docker" section, with an
"Unmanaged" read-only group. Prune buttons open a preview of what will be removed, then run as a Job.

## Run monitor panel (SPEC §17.29, added 2026-11-25, drawn: `RunLive`, `RunLivePhone`)
Drawn as the run tab **Live** (Transcript · Artifacts · Live · Usage & versions) rather than a narrow side panel:
`RunControlBar` under the tabs; transcript left with the `SteerEvent` and the owner's audited kill shown as an owner
tool row (accent diamond), `SteerInput` at the bottom (accent border); right column, one card per row (VM-2807): "Now"
(last tool call, subagent calls, last event), Resources (`ResourceMeter`s with a request marker, memory as "3.6 of
4 GB", Limits…), `ProcessTree` (one line per command, its number small behind it), then background jobs, listening
ports with **Open preview**, child containers with stop + link to Containers and browser session view/close, each only
while it has something to show. Simple mode: Now, Resources and the previews only. Phone: control card (Pause / Stop…,
time ±30), compact process list with kill, ports with Open preview, last steer event, steer input
pinned above the keyboard.
Run page right panel (tab "Live" next to Artifacts): process tree (mono, CPU/RSS columns, kill button per row),
background jobs, listening ports with "Open preview" links, child containers (from the Containers tab), browser
sessions, current tool call + active subagents, resource meters vs requests/limits. Control bar at the top: Pause /
Resume, Time limit (+30 min / −), Stop…, and a **Steer**
input ("Send a note to the running agent") — the note appears in the transcript as an owner event (accent border).

## Packages (SPEC §17.32, added 2026-11-26, drawn: `Packages`)
**Superseded by the Tools section (VM-875, design `docs/design/proposals/VM-877/`):** Settings → Tools has the
sub-tabs Tools (agent request cards, the catalog by category with one preinstall `Switch`, `NodeVersions` dots per
node, List · By node `VersionMatrix`, the 400 px `ToolDrawer` at `&tool=<name>`, Add any package with an Add ▾ menu),
Projects (every project's list) and Advanced (Nix) (migration banner, revision + Update…, channel, store and sync per
node, pins, agent allowlist, recent Nix jobs; `?section=packages` lands here). Project → Settings → Tools replaces the
project's Packages section; the node page has a Tools tab. The text below describes the former Packages pages.
Drawn as global Settings → Packages: header carries the `RevisionChip` (channel · short commit · date) with
**Update…**, a store `UsageMeter` and **Collect garbage**; "Pending approvals" as accent cards (`ApprovalCard`
variant: package + version + size, reason, requesting project · run · task, Approve/Reject) above the search; search
box with result rows and an "Install ▾" scope select; installed table with scope pill (shared teal, project blue),
pinned pill, installed-by + task link and `NodeStatusDots` (green converged, blue installing, red failed). The
project-level and node-level variants reuse the same blocks filtered by scope/node.
Settings → Packages and Project → Settings → Packages: top bar with nixpkgs revision chip (+ "Update…" opening a diff
preview) and store usage meter; search field with results (name, version, description, size, Install ▾ scope);
installed table (name, version, scope, size, installed by + task link, node status dots, actions upgrade/pin/remove);
"Pending approvals" cards from agents (package, version, size, task, Approve/Reject) highlighted with the accent;
"Collect garbage" button runs a Job. Node page: store usage + convergence state per scope.

## Danger zone switches (decision 51, added 2026-11-26, drawn: `Security`)
Drawn on Settings → Security (Tweak `dangerOn` shows the on state): `DangerBanner` full-width `--red` bar above the
page content (white text, remaining time, white "Turn off now" button) — it is global and appears on every page
while a switch is on; the Danger zone card follows the spec below, with each switch in its own row (title, config
key in mono, what it unlocks, remaining time in red when on) and red switches (`Switch` variant `danger`).
Settings → Security → Danger zone: card with `--red` border/tint, two toggles (Controllers may approve gated actions;
Controllers may change security settings), warning text in bold red ("Dangerous: a prompt-injected or misbehaving
agent could approve deploys, open the network or run as root without you"), duration select (1 h default, 8 h,
until turned off), password prompt on enable. While on: persistent red banner under the top bar on every page with
the remaining time and a "Turn off" button.

## Settings → Git (SPEC §17.33, added 2026-11-26, drawn: `SettingsGit`)
Drawn with: providers table (name + default pill, type · URL, `CapabilityBadge`s — teal outlined when present,
dashed + struck through when missing — projects using it, status pill, Test connection / Edit or Fix); deploy keys
per project (fingerprint, public key in a mono box, Copy public key, Rotate, last use); known_hosts rows with pinned /
"key changed" (accent row with Accept + Revoke, old → new fingerprint); Add provider drawer (type segmented
builtin/generic/gitea/github-later, name, base URL, credential: vault token via `SecretPicker` or SSH deploy key,
poll interval, capability note, Test connection). "owner-only" pill in the header.
Providers table (name, type builtin/generic/gitea, capability badges: repos · scoped tokens · PRs · webhooks, status,
Test connection); Add provider drawer with type-dependent fields and vault pickers; Deploy keys section per project
(public key in mono with Copy, fingerprint, Rotate); known_hosts fingerprints with Accept/Revoke. Repos tab shows
each repo's provider and greys out features the provider lacks (e.g. PR mode) with a tooltip.

## Fourth batch (added 2026-11-27, drawn)
Settings sub-nav is now: General · Security · Git · Tools · Packages · MCP · Skills · Prompt builder · Notifications ·
Preview DNS · Secrets · API tokens · Updates & backups · About. Rows on the canvas: "Setup & system",
"Git, tools, packages", "Workshops & lanes", "Nodes, accounts, notifications".

*Implemented (task 376), with recorded deviations:* the sub-nav ends with a 15th entry **All keys** — every config key
with provenance, Override/Reset and Explain, grouped like the former config-only sections (General, Models & policy,
Limits & budgets, Network & security, Git, Other; old `?section=models|limits|security|other` links land there). The
mockups have no place for those keys, and the typed cards cover only the common ones. **Trusted networks** on General
is read-only text: they are master env (`VIBEM_TRUSTED_CIDRS` / `VIBEM_TRUSTED_PROXIES`), so a settings change cannot
lock the owner out. The "History" pointer goes to Activity until the History screen (task 381). Updates & backups
(task VM-579, owner-only) lists the backups (name, time, size, trigger, migrations, "key not included" when the vault
key comes from the environment) with Back up now (the `backup` job followed inline, Open job), the `backups.*` keys
as config rows on the shared Save bar, the restore commands (Compose and native) for the newest backup, and a pointer
to node updates. On General, Tools and Preview DNS, edits share the one
sticky Save bar ("Save · N changes").

*Task 548 (owner feedback 531):* **General** is now every platform setting in the metadata's intent groups (How agents
work, Work cycle, Limits accounts and budget, Safety and isolation, Resources and parallelism, Tools,
Schedule, Notifications, Interface, Storage and retention, Advanced), each a card with title, one-line description and
`SettingField` rows. A **Basic / Advanced** segmented control on top (`?advanced=1`): Basic shows the ~20 keys most
owners change, each group's header says how many more Advanced holds, and groups without Basic keys collapse to a
dashed "N advanced settings · Show" line. The cadence group has a **Preset** bar (Balanced = the defaults, Thorough,
Cheap; "Custom" when the values match none). The account priority card (read-only: priority, states, link to Accounts; VM-1728) sits under Limits; the
scheduler's effective state is the line under its key; Trusted networks stays a read-only card. MCP, Skills and
Prompt builder keys are not repeated — the group description links their sections. **All keys** is gone from the
sub-nav: `?section=advanced|models|limits|other` open General with Advanced on. Dangerous keys carry a red left edge
and a `dangerous` pill (red switch), careful ones a `careful` pill. In a container ≥ 42rem a row is label | control |
badges, narrower it stacks (label + badges, the control below).
*VM-1731:* the **Internal tuning** group (named Advanced until VM-2814) holds database health alerts, the self-test watch, memory-based
placement, git proxy limits, context budgets, vibem MCP tools per mode, permission expiry, plus previews, git polling,
integrations and scans until VM-1757 moves those out: a closed card at the end of General in both views ("Internal
tuning · N settings most installations never change · Show"), every key of it once opened; its keys appear nowhere else, and a
`?setting=<key>` link to one opens the card instead of the Advanced view.
*VM-2814:* every on and off is a switch, also a key stored as `on`/`off`; a switch shows no struck-through old value.
While danger mode is off its row stands alone, with a link to the Danger zone and "Show its settings (N)"; the zone of
the Schedule times is said once, in the timezone row.

*VM-2780:* Advanced starts with a list of its groups, each a link to its group (one scrolling line on phones); the link
to a closed group opens it. How agents work leads with the model table, then Model rules (conditions in words, "Edit as
JSON" behind the button), Context limits as one table (a row per kind of session, Warning and Critical, one field for
`300,000`, `300k` or `40%`) and Task types.

*VM-2804:* the notification table is in the **Notifications** section only; General has one line, "Notifications: web push
and ntfy", with a link there, and a `?setting=` link to one of the table's keys gets a note that links to its cell. The
section's other settings are one card like every setting list, "Reports and alerts"; Explain opens under a row.

*Task VM-1646 (proposal VM-1592 §7):* the cadence group is the **Work cycle** section (global and project; it
replaces "Testing and merging cadence"). Inside its card the rows are split into **subgroups**, each a small uppercase
title on the `s1` band with an optional note line under it, then its rows: **Cycle** (cycle size, close after; on a
project the live line "Cycle 14 · filling 6/10 (3 in progress, 3 in review) · cycle 13 testing" from `GET
/projects/:id/cycle`), **Tests** (tasks need a test run, test verification, may write tests, focus, tests beside dev,
test sessions), **Dev** (dev verification, browser checks, subagents), **Parallelism** (dev runs, research/design runs
at once; the note links Board › Lanes and shows the cluster cap read-only with a link to its row), **Time** (run length
per mode; under each the derived "No new task in the last 30 min, time warning 15 min before the end"), **Review and
merge** (complete parent on, stuck in review, merge tasks per merge run, ask about merge conflicts) and **Stalls and
housekeeping** (retrospective, duplicates, stalls, diagnose failures). The prompt builder keys of Tests, Dev and Review
show here as well as in Prompt builder; controller session sleep moved to Resources. Subgroups with no row shown
(Basic) are left out. Owner-only keys stay disabled for controllers as everywhere.

*Task 550:* **Project · Settings** uses the same groups: the sub-nav is General · MCP · Skills · Prompts · Packages ·
Secrets · Danger zone; General = the Project facts card (with "Set in this project": each project override as a link to
its key) above the grouped settings with Basic/Advanced. A key the project sets has the badge **this project** (blue) with
Reset and the platform value struck through; a key set on the platform has **platform** and the link **Platform
setting →** (to `/settings?setting=<key>`); keys at the built-in value carry no badge (VM-2882). Per-mode keys
(`modes.dev.*`, `network.test.*`, `run_as.merge`, …) are rows of their own, so a per-mode override shows on its row.
Old `?section=models|limits|placement|gates|other` links open General with Advanced on. `?setting=<key>` on either
page scrolls to the key (opening Advanced when it is not Basic) and flashes the row with a short accent wash
(`.vm-flash`).

*VM-2819:* the Project card ends with the form for description, definition of done and (expert mode, products) priority:
edited fields are saved together; after a version conflict the typed text stays and the newer value shows under each
field that changed on both sides. Danger zone: **Mark as done…** above Archive, with a confirmation that says what
stops; a done project shows **Reopen** there.

*Task 549:* both Settings pages have a **Search settings** box above the section: it matches labels, keys,
descriptions, group titles and current values of every setting plus the settings sections (MCP, Git, Secrets, …;
`ui/settingsSearchModel.ts`), lists 20 results (label, group, "· Advanced", key, description), says how many there are in all and shows the rest on
demand (VM-2595), with links — **Open** on the platform page and on a project page (keys of a dedicated section open
that section: Permissions with the key's role, Tools, the notification table). A project page
(VM-1020) searches only what the project can set — the keys of its config (the platform-only `controllers.danger_mode*`
left out) and the sections it has — marks each changed key with its `ProvenanceBadge`, and ends the list with **Search in
platform settings** (`/settings?q=<query>`, whose box starts with it). The **Ctrl K** palette adds up to 4 matching settings to
"Jump to" (sliders icon), to the open project's value when you are in one, else to the platform's.
*Tasks VM-2779, VM-2795:* on phones the section select is the title of both Settings pages (platform and project), with
every section and its count of changed settings ("General · 1 override"): one row with the section's main action (Add
secret, Create token), the search folded into an icon ("Find a setting") and History & undo as an icon. The heading
"Settings / <section>" is there for screen readers only, and a card that is the whole section shows no title
(`CardHeader` `phone`).

- **First-run setup** (`SetupWizard`, `SetupPhone`; onboarding v2, VM-1750): centered flow, no app chrome.
  `SetupStepper` (done = green check, skipped = dashed "–", current = accent number) for five screens: code and
  password → AI account → first project → first task → ready check. Screen 1 stacks the setup code (52 px field with
  accent border, the install kind's log command in a dark mono box), the password pair, the Defaults fieldset and a
  muted line naming what is deferred (tools, git, notifications). Screens 2–4: Skip beside the primary button, which
  names the action (Set up and sign in, Create project, Add task, else Continue). Screen 2 without an account: **Add an
  AI account** is the primary button, Continue comes once an account exists (VM-2805). Screen 3: three source cards (From a
  description, Empty repository, Existing repository) in one row, stacked on phones; the description is a textarea. Screen 5 (`ReadyCheck`): a bordered
  list, one row per check — green check, red ✕ (missing, bold label) or dashed circle (pending) — with a muted detail
  line and the fix button on the right (below on phones); the footer has Back, "2 missing" / "Ready", Finish later and
  **Start the first run** (primary, play icon). Phone: progress dashes and "n / 5"; pinned at the bottom the primary
  button at full width (48 px) with Back and Skip as text buttons on one line under it, about 110 px in all (VM-2805).
  The dashboard checklist reuses the ready check below its steps once only the last one is open, with Start under the
  list and without the rows it already lists.
- **Settings → Security** (`Security`): change-password card (current / new / confirm, rule hint, "other sessions are
  signed out"), active sessions table (device, IP, last activity, expires, Sign out; "this device" pill; CLI tokens
  point to API tokens) with **Sign out all others**; Danger zone (see section above) and the global `DangerBanner`.
- **Settings → About** (`About`): product header (logo, version, MIT, update state linking to Updates, Copy diagnostics);
  key/value grid with Copy buttons (version, build and commit in one line with one Copy, build time UTC + owner timezone, image digest, node protocol range, uptime, data
  dir size); nodes table (version, protocol, runtimes, uptime, update-available pill + Update); licence card with
  LICENSE / THIRD_PARTY.md links and licence counts. No figures of the master's memory or database here (VM-2790).
- **Settings → Diagnostics**: self-test report, then in expert mode only database maintenance and two cards that are one
  line until opened (`FoldCard`): Database statistics and Master memory (VM-2790); the master log last. A chart's scale
  label stands on a line above the plot, never inside it.
- **Settings → Secrets** (`Secrets`): vault info strip (one sentence: encrypted, never shown again, back up `master.key`) with export, import and, when there are some, "Delete N unused secrets…" (VM-2836)
  with Export / Import; table (whole name in mono with a scope pill under it only for project (blue) and system (gray)
  secrets, used by, updated, Rename / Replace / Delete), stacked rows while the card is under 768 px wide (VM-2782); **Add
  secret** drawer (env-var name rule, write-only value, scope: global stays on the master vs selected projects).
- **Settings → API tokens + Updates & backups** (`ApiTokens`): tokens table (name, scope pill owner accent /
  controller blue, created, last used, expires, Revoke) with a one-time `RevealOnce` box after creation; Updates card
  (installed/available, channel stable/edge, policy auto/notify/manual, "DB backed up before migrating", Update
  master); Backups card (schedule, target, retention, what is included, recent backups with restore…, Back up now /
  Restore from file).
- **Settings → Tools** (`SettingsTools`): catalog card with search + filter chips (All, ★ Recommended, Preinstalled,
  tool/nix/mcp), category groups, rows (name, ★, description, source tag, size, preinstall `Switch`); "Installed on
  nodes" table (tool × node versions — outdated in yellow, missing as —, policy select per tool, pin source) and a
  notify-policy update card (Install / Skip); footnote on session version stability and rollback.
- **New → Workshop** (`NewWorkshop`): "+ New ▾" menu (Project / Workshop / Import a folder / Import an archive) over the Projects list
  (kind pill product blue / workshop teal, dormant pill); dialog: one-sentence textarea (accent border), derived name
  line, attached repos rows (URL, target path, ref, ✕, + Add repo), device hint, Create & start chat.
- **Workshop page** (`Workshop`): header with workshop + dormant pills, last visit/device/node meta, Promote to
  product; tabs Chat (default) · Files · Runbooks · Memory · Terminal · Settings; `SummaryStrip` "Where we left off"
  above the chat; wake step shown as a tool row (workspace restored, attached repo fetched); right column:
  `RunbookCard`s (Run now, schedule/trigger, policy segmented ask|auto, last run), attached repos with fetch state,
  memory chat summaries. *As built (VM-712):* the product tabs a workshop still has (Controller, Board, Runs, Repos,
  Automations, Containers) sit behind a **More** toggle after Settings that opens a second row of pill links (open
  while one of them is current); Terminal is the workbench terminal pane without sub-tabs (Files keeps Browser ·
  Files); the right column starts with the chat list; an attached repo's fetch line is the newest chat's start
  (no per-repo fetch time). *VM-2763:* **Send is the only main (orange) button**; New chat and Run now are secondary.
  With no chat open the main column has the shared `Composer` (the first message starts a chat; a chip in the box opens
  provider, model, effort and node), under it the chat list and the last summaries, at the side runbooks and repos; New
  chat puts the caret into the box (from an open chat it goes there first), there is no New chat dialog. With a chat open
  the right column has list, runbooks, repos and summaries. All headings are 13 px semibold. Below 1024 px one column; an
  open chat stands alone with a back link.
- **Board › Lanes** (VM-1442, design VM-1426 artboards 03/04; the Lanes tab is gone, `/lanes` redirects here): the
  lane controls on top in one row (`Lane controls`, VM-2750: "N of M lanes in use · Change limit" on the left, the term's
  hint says what the limit means; + Lane / Allow lanes… on the right, off at the limit with the reason as its tooltip), then one **Swimlane** per open lane (VM-1458): a compact header in the
  lane colour (badge, name, state pill paused / paused · stuck / idle / open or the live run as a link, a green
  progress bar with "n/m done", an order tag only for what differs from a plain ordered lane: "unordered", "skips held tasks", "waits for merge", **Settings**, ⋮ with Run in this
  order (Any order on an ordered lane) and Close lane…), the blocker line under it (the paused line with
  a yellow sign, or in grey without one the idle reason as a sentence, "Waiting for SM-1, which is in progress.", with
  "Open <KEY>"), then ready / in progress / review / done columns, each folded
  to its first 4 cards (done: the newest 2) with "+ N more" unfolding it, as the board's compact `TaskCard` without its lane badge; an ordered lane shows its numbered
  `LaneOrder` list instead (drag / Alt+↑/↓, the next task highlighted, remove, Add a task…; the policy and
  wait-for-merge controls stay in the drawer). The main stream ("Tasks outside every lane") is the last swimlane.
  Under them the closed lanes fold into one dashed line "Closed lanes · 9  W, X, Y … newest first" that unfolds to
  the list (when and why each closed). Phones stack the columns and hide the empty ones; the header facts wrap to a
  second row. From 768 to 1279 px (VM-2744) the lane's name takes the free room (at least 120 px), **Settings** is an
  icon button, and the order tag and run profile stand on a second row; wider, they are cut before the name.
  **Settings** opens the **LaneDrawer**
  (`?lane_settings=<key>`; 420 px side drawer at 1280, a full-screen sheet on phones; ✕ or Escape closes it) with
  every setting of the lane (VM-2752): the title "Lane A · <name>" with the state and progress beside it, the paused
  line, section "Lane" (name, preferred model and node, owned paths, ending in Save / Discard), section "Order" (saved
  at once: "In this order | By priority", for an order what happens when the first task is held and wait for merge, then
  the tasks with the title on a line of its own, drag, add/remove), why it is independent, and at the very end Close
  lane… as a red button.
- **Board with lanes** (`Lanes`): the **Lanes panel** (VM-481, VM-1441, VM-2751): while a lane is open, one grey "Lanes
  3 of 8 · 1 stuck, 1 running ▾" chip in the board's chip row (orange only while a lane is stuck; the states in words,
  no dots) that opens the panel; no lane open = no chip, + Lane lives in Board › Lanes. It starts collapsed
  at every width, the choice is remembered per browser (`vm-lanes-panel`). Open: Open the Lanes view, Change max dev
  runs…, then a
  wrapping strip of compact `LaneItem`s (lane-colour left border,
  badge + name as the expand button, state: "paused: <reason>" with its task key as a link to the merge task, the live
  run "dev · running 9 min" as a link, idle or open, progress n/m in mono); a click shows one lane's `LaneDetails` in
  place below the strip (colour top border, owned-path chips, idle reason, justification, "Its n tasks in the Lanes
  view" = `?view=lanes&lane=<key>` with "Show all lanes", a small red "Close lane…" text button, ✕ hides); swimlanes (one per lane + "main stream", columns ready / in progress /
  review / done, live cards with accent border; Board › Lanes above); Runs list grouped by lane with the exclusive test session on its own
  "all" row. Lane colours come from the status-neutral set (blue, teal, then gray for main stream); a third and fourth lane take a deeper blue / teal with an outlined badge (VM-424), never the main stream's gray.
- **Add node** (`AddNode`): dialog over Nodes: join token (one-time, expiry, pins the CA, New token); method segmented
  docker compose / install.sh with a dark `CommandBlock` + Copy; live `JoinProgress` checklist (connected + TLS,
  hello with hardware, data dir, tool preinstall job with per-tool bars, account logins still needed with a direct
  login button); Close / Open node.
- **Account login + matrix** (`AccountLogin`): accounts × nodes `AccountNodeMatrix` (cells: state pill + meta, Re-login
  button on invalid, accent tint on the cell being logged in); device-code dialog: verification URL (Copy/Open), big
  mono code in a dashed accent box, waiting spinner with expiry countdown, Cancel login, note on throwaway container.
- **Settings → Notifications** (`Notifications`): three channel cards (Web push devices with Test/✕ and "Enable on this
  device"; ntfy server/topic/token + test state; Telegram bot token + chat id); routing table (event, urgency pill,
  checkboxes per channel, digest, bypass quiet hours); quiet hours / digest / auto-resolve pause row.
- **Settings → Preview DNS** (`PreviewDNS`): explanation of `<run>-<port>.<suffix>`; two radio cards (public wildcard
  IP DNS with sslip.io/nip.io select and example host; own wildcard domain with field + Check DNS); `DnsCheckResult`
  list (✓/✕/– per check incl. VPN resolution and TLS note); how-to buttons (router/dnsmasq, Pi-hole, AdGuard Home,
  Umbrel, WireGuard DNS) with a dnsmasq snippet and docs link.
