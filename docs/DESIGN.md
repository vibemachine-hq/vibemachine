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
→ dark) and map them in `tailwind.config` (`colors: { bg: 'var(--bg)', s1: 'var(--s1)', … }`).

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
| `--ac` / `--acTx` | `#FF8C42` / `#1A0F05` | `#C2410C` / `#FFFFFF` | primary button, active tab underline, owner-action badges, blocked, approvals |
| `--ac2` | `#FFB07A` | `#9A3412` | accent hover / secondary orange (charts, focus ring) |
| `--blue` | `#6CB6FF` | `#0B5FBF` | in progress, dev mode, info, links |
| `--yellow` | `#E9C46A` | `#8A6A00` | review, test mode, proposals, warm temperature |
| `--teal` | `#4FD1C5` | `#08747D` | verified, task-level provenance |
| `--green` | `#5BD47A` | `#1A7A35` | done, ok, healthy |
| `--red` | `#FF7B72` | `#C22F28` | urgent, failed, limited, destructive |
| `--gray` | `#8B94A1` | `#5B6371` | backlog, idle, disconnected |
| `--addBg` / `--delBg` | green/red at 12 % | 10 % | diff lines |
| `--scrim` | `rgba(5,6,8,.62)` | `rgba(20,23,28,.38)` | dialog / palette backdrop |
| terminal surface | `#0B0D10` / text `#D7DBE0` | same | terminals and log viewers stay dark in both themes |

Tinted fills: `color-mix(in srgb, <colour> 15%, transparent)` behind text of that colour (pills).
Colour pairs that must be told apart (done/failed, ok/limited) also differ in lightness or carry an icon/word.

**Type** — Inter 400/500/600/650/700, JetBrains Mono 400/500/600.
H1 22/650 (page), H2 16/650 (section), H3 14/600 (panel), body 13/400 line-height 1.45 (phone 14),
mono 12, label 11/600 uppercase tracking .06em, micro 10/700 (provenance badge, rail badges).

**Spacing** — 4 px base: 4, 6, 8, 10, 12, 14, 16, 20, 24, 32. Page padding 24 (phone 12–16). Card padding 12–16.
**Radius** — 4 tags/badges, 6 buttons/inputs/tool rows, 8 cards (12 on phone), 999 pills.
**Sizes** — control height 32 (desktop) / 44–48 (phone, touch), nav item 34, rail item 40, top bar 58.

## 3. Layout and navigation
- **Shell**: left sidebar 232 px (logo, nav, pinned project list, "Global controller" button at the bottom) + main.
  On dense screens (Board, Run, Nodes, Accounts, Settings) the sidebar collapses to a 56 px **icon rail**; the user can
  toggle and the choice is remembered (localStorage). Below 768 px: no sidebar, **bottom tab bar** (Dashboard, Inbox ·N,
  Projects, Nodes, More) with 52 px targets.
- **Nav items**: Dashboard, Inbox (badge = open items, orange), Activity, Projects, Nodes, Accounts,
  Settings. Global search in the top bar (Ctrl K opens a command palette).
- **Project page**: header (name, status pill, meta in mono, Pause, "Run now ▾" split button with mode choice) +
  tab bar: Controller (default) · Board · Milestones · Runs (live count) · Chats · Memory · Repos · Settings.
  Active tab = 2 px orange underline.
- Everything is reachable by URL (`/projects/:slug/board?task=SM-312`), drawers included.
- Live data via WS `/events`; new items fade in, never reorder under the cursor.

## 4. Components
| Component | Notes |
|---|---|
| `StatusPill` | task status (backlog gray, ready tx2, in progress blue, review yellow, verified teal, done green, blocked orange (accent), waiting tx2 + clock icon, cancelled tx3); also run status and node state |
| `ModePill` | mono text: dev blue, test yellow, merge teal, controller/chat gray |
| `ProvenanceBadge` | outlined micro badge: global tx3, project blue, mode yellow, task teal |
| `Tag` | mono 11 px on s3 — labels, node labels; taints in orange text |
| `Button` | primary (orange, one per view), secondary, danger (outlined red), icon-only (needs aria-label) |
| `SplitButton` | "Run now ▾" → dev/test/merge |
| `Card` | s1 + 1 px border; selected = orange or tx3 border |
| `TaskCard` | key (mono), priority P0–P3 (red/orange/tx2/tx3), source tag (owner/controller/agent/test/project:X), title, optional flag pill (blocked/waiting/rejected/owner review), meta line (run, node, attempts) |
| `TaskDrawer` | 380 px right drawer: key + status, title, fields grid, acceptance checklist, handoff (mono block), assumptions, runs/commits/inbox links |
| `InboxCard` | type pill (urgent red / approval orange / question blue / proposal yellow / blocked orange / limit red), blocking pill, project, age, title, meta. Expanded: context block, **option buttons** (letter + label + hint, default marked with orange border + "default" badge), free-text answer, Discuss (opens controller), Snooze |
| `ApprovalCard` | gate name, summary of what will happen, evidence (tests, run link), Approve (primary) / Reject |
| `TranscriptMessage` | assistant text (13 px, max 72ch), owner bubble (s3, right aligned) |
| `ToolCallRow` | collapsed by default: status icon, tool name, one-line args (ellipsis), result summary (green/red), chevron; `vibem` calls use a orange diamond |
| `DiffBlock` | mono, hunk header tx3, add/del backgrounds, collapsible per file |
| `PromptRow` | first row of a run: "Prompt: harness dev v7 + rules + state + task · 9.8k tok", expandable |
| `ReadOnlyBanner` | blue tint + lock icon on runs; explains Takeover |
| `ResourceMeter` | label + 6 px bar + value (CPU blue, RAM teal, temperature green→yellow→red by threshold) |
| `Sparkline` / `BarChart` | simple bars, no axes clutter; legend chips |
| `Switch` | 34×20 toggle (checkbox semantics) — device expose/exclusive, MCP per mode |
| `ConfigTable` | key (mono tx2), effective value, provenance badge, overridden value struck through, Override/Reset |
| `ExplainPanel` | provenance chain global → project → mode → task with the effective value in orange |
| `KPI` | label, mono 24 px value, sub line |
| `Segmented` | on_limit policy (wait/fallback/ask), view toggles |
| `CommandPalette` | Ctrl K: modal over a scrim; groups "Actions" (verb + object, e.g. "Run now · SyncMusic · test") and "Jump to"; ↑↓/↵/Tab hints in the footer |
| `ProjectTabs` | project header (name, status pill, Pause, Run now ▾) + tabs Controller · Board · Milestones · Runs · Chats · Workbench · Containers · Memory · Repos · Automations · Settings |
| `SubTabs` | small pill tabs inside a page (Workbench Browser/Files/Terminal, prompt-builder modes dev/test/merge) |
| `SettingsSubNav` | 150–200 px vertical list for settings sections (global and project); active item s3 |
| `Dialog` | centered card on `--scrim` (dark `rgba(5,6,8,.62)`, light `rgba(20,23,28,.38)`), title + close, primary action bottom-right |
| `Drawer` | 380 px right panel on s1 for edit forms and logs (MCP edit, job logs, task drawer) |
| `TemplatePicker` | 3-column grid of template buttons (name + one-line stack); selected = orange border |
| `MilestoneCard` | key, title, status pill, done/total, segmented progress bar (done green, review yellow, in progress blue, blocked orange), acceptance line, meta |
| `SegmentedProgress` | 10 px bar split by status colours (milestones, test reports) |
| `ChatList` / `ChatItem` | 300 px list of manual chats (title, provider · model · age); "New chat" popover with provider segmented, model, effort, node |
| `MemoryItem` / `MarkdownViewer` | list rows (key, title, superseded pill) + rendered markdown (h1/h2, code, pre, lists) with tags/tasks and export line |
| `RepoCard` | name, role pill (workspace orange, code blue, reference gray), read-only pill, key/value grid (remote, path, branches, agent branch, push allow green / deny red, integration segmented direct/PR, mirrors per node) |
| `FileList` / `DiffFile` | changed files with status letter (A green, M teal, D red) and +n; diff card with inline review comment |
| `ChecksSummary` | per-suite pass/fail/skip lines (mono), used on PR review and run artifacts |
| `ArtifactThumb` / `Gallery` | checker-placeholder thumbnails with a mono label (name · viewport), large selected preview, "Compare with run #…" |
| `TestReport` | junit summary: totals, segmented bar, per-suite table, failing test block (red outline, message, filed task link) |
| `BrowserFrame` | agent-activity banner (orange tint: "Agent is driving · action", Take control / Hand back), browser tabs, back/forward/reload, URL bar, quick-links select, Screenshot, live viewport; footer with stream fps, profile, idle timeout |
| `FileTree` | mono rows indented 14 px per level, status letter at the right, selected s3; search field on top (names + content) |
| `CodeViewer` | header (path, modified pill, language · lines · size, Open in chat, Download), line numbers, changed lines tinted orange 10 %, syntax: keywords orange, strings green, functions blue, comments tx3 |
| `ImageCompare` | toolbar (Fit, 100 %, zoom −/+, Compare side by side), two checkerboard panes with ref labels; the newer pane has an orange border |
| `TerminalTabs` / `Terminal` | tabs with status dot and `root` pill for root shells; terminal surface is always dark (`#0B0D10`, text `#D7DBE0`) in both themes; reconnect banner (orange tint, spinner, Retry now); status bar (worktree, cols×rows, shortcuts) |
| `ExtraKeyRow` | phone terminal: two rows of 44 px keys (Esc, Tab, Ctrl (toggle, orange when held), Alt, \|, ~, /, arrows, PgUp/PgDn, Paste) above the system keyboard |
| `ActivityRow` | time, colour square, type tag, project, text, actor (mono), link (open/diff/undo) — grouped by day |
| `SearchResult` | type pill + title + meta, snippet with `<mark>` (orange 28 % tint) |
| `ProposalCard` | controller proposal: orange border, key/value grid (goal, template, milestones, placement, cost), questions with defaults, Approve & create / Adjust / Discard |
| `TrustedNetworkRow` | CIDR (mono), label, state pill, remove; add row with CIDR + label |
| `OrderedList` | drag handle ⋮⋮, position number, item, state pill (account order) |
| `McpRow` | name + kind pill (built-in orange, preinstalled gray, custom blue), transport, per-node status (✓/✕), tools count (allowed), est. tokens coloured by cost (tx2 / yellow / red), modes, enable switch |
| `SecretPicker` | select showing `{{secret:NAME}}` references; detected secrets in imports get an orange notice "moved to vault" |
| `PromptOption` | row: label, provenance badge, control (switch / segmented / number); optional "enforced by runtime" gray pill |
| `PromptBlock` | preview block: mono text with 3 px left border in provenance colour, header "## name · layer · tokens"; dynamic context blocks use a dashed teal border |
| `VersionRow` | version (mono, bold), description, actor · time, Diff/Revert |
| `SkillItem` / `SplitEditor` | skill rows with kind pill (built-in gray, custom blue, override orange); editor = raw SKILL.md (frontmatter keys orange) left, rendered preview right, file chips, "Enabled for" checkboxes |
| `JobRow` | kind tag, title, scope, status pill (queued gray, running blue, succeeded green, failed red, cancelled gray), progress bar + message, attempts, start, Logs/Cancel/Retry |
| `LogViewer` | dark mono log panel (same surface as Terminal), latest line marked with an orange cursor |
| `RuleCard` | automation: name, last-result pill, enable switch, WHEN / IF / THEN clauses as bordered chips (keyword in orange micro caps) |
| `EnvironmentCard` | name (mono), health pill, approval-gate pill, Deploy / Request deploy button, URL, target, last deploy, action |
| `UndoPreview` | actor + range selects, checklist of changes (kind tag, text, time), conflict notice (yellow tint), "Undo n changes" |
| `ResourceStack` | 12 px bar: total = track, allocatable = dashed edge, requested = orange 45 %, used = teal; editable numeric cells (reserve, allocatable, per-run max) |
| `GpuRow` | id + model/driver, expose switch, share segmented (exclusive / shared · max N), VRAM stack, assigned run |
| `ContainerTable` | grouped rows (group header on s2: kind label + count); columns name + ref, node, image, state pill, uptime, CPU/RAM mini meters (44 px, blue/teal), ports (preview links), created_by tag, row actions logs / term / stop·restart / ✕ (24 px buttons); orphaned rows: 3 px accent left edge + 8 % accent tint |
| `MiniMeter` | 44×5 px inline bar before a mono value, used in dense tables |
| `ImageLineage` | "base → image" in mono with an accent arrow, `current` pill, digest, node, size, last used, rebuild/delete |
| `PrunePreview` | dialog: checklist of containers/images/volumes with reason pill or size, "frees ≈ X GB", Prune n items (runs as a Job) |
| `RunControlBar` | toolbar on s1: Pause/Resume, Stop gracefully, Kill (danger), time used/limit with −30/+30, CPU and RAM range sliders (accent) with "value / max", "all actions audited" |
| `SteerInput` | composer with accent border, label "Steer · send a note to the running agent", hint "delivered at the next turn — no takeover", Send note |
| `SteerEvent` | transcript item: accent 1 px border + 3 px left edge, 8 % accent tint, mono header "owner · steer · time", note text |
| `ProcessTree` | mono table: pid (tx3), indented command (14 px per level, ellipsis), CPU % (yellow when hot), RSS, runtime, kill (small danger button); root process has no kill |
| `PortRow` | `:port process (purpose)` + Open preview button (tunnel link) or `internal` tag |

Icons: inline stroke SVG (1.8 stroke, round caps), 16 px in nav, 14 px in buttons; lucide-react is fine as source.
No emoji in UI.

## 5. Screens (artboards)
- **Dashboard** (`Main`): KPI row (runs/slots, open questions, tasks today, tokens today); left column: live run
  cards (project, mode, task, node, account·model, tokens, commits, progress vs `max_run_minutes`, last tool line)
  and activity feed; right column: "Needs you" (top 3 inbox), nodes meters, accounts 5 h window bars.
- **Inbox desktop** (`Inbox`): header counters + view chips (Open/Answered/Archive), type chips + project filter;
  two panes: list (440 px) and detail (context, options, text answer, Answer/Discuss/Snooze, note where the answer
  goes).
- **Inbox phone** (`InboxPhone`): mobile-first — urgent card expanded with full-width 48 px option buttons, approval
  card with two equal buttons, compact rows for the rest; bottom tab bar. One tap answers.
- **Dashboard phone** (`DashPhone`): owner-action card first, then runs, nodes, limits.
- **Project · Controller** (`Controller`): pinned chat (header shows scope, model, context usage `118k / 150k` and
  "Fresh context" button); tool calls collapsed; controller results summarised as task lists with status pills;
  composer with @task mentions; right panel: milestone progress, live run, counters, latest ADRs.
- **Project · Board** (`Board`): toolbar (Kanban/List, milestone, source, labels, mode filters, + Task); columns
  backlog, ready, in progress, review, verified, done, waiting (horizontal scroll); blocked/waiting/rejected are
  flags on cards, plus the waiting column; drawer open on SM-312.
- **Run** (`Run`): breadcrumb, mode + status pills, Terminal / Takeover (primary) / Stop (danger); meta line (node,
  account, model+effort, image digest, tokens in/out/cache); time bar; read-only banner; transcript; right panel:
  task, agent todo list, branches per repo, devices.
- **Nodes** (`Nodes`): table (node, role, state, CPU, RAM, temp/throttle, runs, labels·taints, version); detail of
  the selected node: Cordon/Drain/Update, CPU sparkline, capacity inputs, work windows; devices table with
  expose/exclusive switches, protect select, lock owner; system disk is locked (never exposable).
- **Accounts** (`Accounts`): pool table in priority order (drag handle), state, 5 h and weekly bars with reset times,
  nodes where logged in, allowed projects, tokens today; on-limit policy card (segmented + fallback details);
  14-day stacked bars claude/codex.
- **Project · Settings** (`Settings`): sub-nav (General, Modes & models, Limits & budget, Placement, MCP, Prompts,
  Gates, Secrets, Danger zone); config table with provenance and overrides; explain panel; MCP × mode switch matrix;
  sticky Save with change count.
- **Tokens** (`Tokens`): both themes side by side — surfaces, accents, status pills, provenance, mode pills,
  buttons, type scale.

Navigation added with the second batch (applies to all screens; the first batch's mockups predate it): the global
rail/sidebar is Dashboard · Inbox · Activity · Projects · Global controller · Nodes · Accounts · Jobs · Settings;
project tabs gain **Workbench** and **Automations** (`ProjectTabs`). Dense screens use the 56 px rail.

- **Projects** (`Projects`): counters line, Import archive + New project; status chips + sort; table (name + prio/repos,
  status, current task, milestone bar, last run, next mode pill, tokens today, template tag). **New project dialog**
  (Tweak `dialog`): name field with live slug ("folder and repos are created automatically · rename any time"),
  optional `TemplatePicker` (generic, node-ts, python-uv, rust, android, docs-only), hint to describe it to the
  global controller instead, Create project.
- **Projects phone** (`ProjectsPhone`): status chips, one card per project (name, status, tokens, current task,
  milestone bar), "+ New" in the header, bottom tab bar ("More" leads to Jobs/Settings).
- **Milestones** (`Milestones`): legend + "+ Milestone"; `MilestoneCard` per milestone, current one with orange
  border; acceptance and "checked by test run #…" meta; "tasks →" links to the Board filtered by milestone.
- **Chats** (`Chats`): left `ChatList` with "New chat" popover (provider Claude/Codex, model, effort, node; note
  that with an active run the chat gets its own worktree `vibem/chat-<n>`); right: chat header (title, provider ·
  model pill, branch pill, node · tokens, Open in Workbench, Merge changes), transcript with collapsed tool calls,
  composer with per-message model select.
- **Memory** (`Memory`): left full-text search + kind chips (State, Decisions, Facts, Run summaries, Notes) and
  `MemoryItem` list (superseded entries greyed with pill); right `MarkdownViewer` for the ADR with History /
  Supersede / Edit, tags + linked tasks, export path and "Export now".
- **Repos** (`Repos`): git-provider line (Gitea URL, machine account, token state, Re-issue token, + Add repo);
  grid of `RepoCard`s — workspace, code (PR mode), reference (read-only, pinned) — with integration strategy
  segmented `direct | pull request` per repo.
- **PR review** (`PRReview`): breadcrumb project / task / PR #, status pills (awaiting review, checks passed);
  title + branch line; three panes: `FileList`, diff with an inline draft comment, right column with
  `ChecksSummary` (from the test run), artifact thumbnails, acceptance checklist, review comment, **Approve & merge**
  (primary) / **Request changes**; note that requested changes go back to the task as notes.
- **Run · Artifacts** (`RunArtifacts`): run header + run tabs (Transcript · Artifacts · Usage & versions);
  `TestReport` card, artifacts table (name, kind, size, retention, open), screenshots `Gallery` with a large
  selected preview and "Compare with run #…" (opens `ImageCompare`).
- **Workbench · Browser** (`WbBrowser`): `SubTabs` Browser/Files/Terminal, session select (run-shared or project
  browser), node + memory line, "Pop out beside run"; `BrowserFrame` with the agent-activity banner and **Take
  control** (becomes **Hand back** while the owner drives); the agent's target element is outlined in orange with an
  "agent" tag in the live view.
- **Workbench · Files** (`WbFiles`): repo + ref selects (worktree of a live run with "n uncommitted" pill, branches,
  commits), Diff vs main; `FileTree` with search; `CodeViewer`; below it the image state: `ImageCompare` of two
  screenshots side by side (before/after). Markdown, PDF and binary files use the same header pattern.
- **Workbench · Terminal** (`WbTerminal`): `TerminalTabs` (workspace · node · runtime, run read-only, node shell with
  `root` pill), terminal in the **reconnecting** state (banner keeps the scrollback promise), right card "New
  terminal" (kind workspace/run/node, node, environment docker/host, worktree) with the read-only/takeover and
  audit notes.
- **Terminal phone** (`TerminalPhone`): back + title + connection pill, session chips, terminal, `ExtraKeyRow`,
  system keyboard area.
- **Activity** (`Activity`): live pill; project / actor / time-range selects; type chips (Tasks, Runs, Tests, Inbox,
  Limits, Nodes, Config & prompts, Deployments, Automations, Jobs); `ActivityRow`s grouped by day with contextual
  links (config rows link to History with "undo"); Load older (cursor pagination).
- **Search + palette** (`Search`): large query field with count + latency, type tabs with counts, `SearchResult`
  list with highlighted snippets, filter card (projects, date). `CommandPalette` overlay (Tweak `palette`).
- **Global controller** (`GlobalController`): Controller layout with scope `controller:global`; example
  `ProposalCard` for a new project (goal, template, milestones, placement incl. a not-yet-exposed USB device, cost
  vs weekly window, questions with defaults); right panel: projects with mode/status pills, counters (inbox, runs,
  jobs, week), node memory bars, scope note.
- **Login** (`Login`, `LoginPhone`): centered card (logo, "Sign in", reason "outside a trusted network", password,
  inline error with remaining attempts, keep-signed-in checkbox, primary button); footer with the client IP and the
  trusted networks that sign in automatically. Phone: 48 px field, 50 px button, keyboard-friendly.
- **Settings · General** (`GlobalSettings`): `SettingsSubNav` (General, Models & policy, Limits & budgets, MCP,
  Skills, Prompt builder, Notifications, Network & security, Git provider, Secrets, Templates, Backups, API tokens,
  Updates); cards Time (owner timezone, quiet hours, digest, pause auto-resolve during quiet hours), Trusted networks
  (`TrustedNetworkRow`s + add row, trusted proxies line), Account order (`OrderedList`); Save with change count and a
  pointer to History.
- **Settings · MCP** (`MCP`): Import JSON / Check all / + Add server; table of `McpRow`s (built-in `vibem-mcp`,
  preinstalled servers, a custom http server); inline **Import JSON** panel (pasted snippet, secret-detected notice,
  "Move secret & import"); **edit drawer**: name, scope, providers, transport segmented stdio/http/sse (stdio shows
  install kind/package/version, command, args, env instead of URL/headers), URL, headers with `SecretPicker`, tool
  allowlist chips, default modes, check result with tools exposed and tokens per session, Delete / Save.
- **Prompt builder** (`PromptBuilder`, project Settings): mode `SubTabs` dev/test/merge, provenance legend,
  Discard / Save as vN; left: option groups (Testing, Allowed actions, Session) of `PromptOption`s and "Additional
  instructions" per layer (global, project, mode); right: live preview of `PromptBlock`s with total tokens and the
  dynamic budget, context-provider block (memory, repo map, code search tokens), `VersionRow` list with Diff/Revert.
- **Settings · Skills** (`Skills`): kind chips (All, Built-in, Custom, Overrides), `SkillItem` list, `SplitEditor`
  for the selected skill (override of a built-in: Reset to built-in, Diff vs built-in, Save vN), enabled-for modes.
- **Jobs** (`Jobs`, `JobsPhone`): status and kind chips; table of `JobRow`s; logs `Drawer` with progress, step
  message, `LogViewer`, Cancel / Download log and the retry/backoff note. Phone: running job card expanded (Logs /
  Cancel), failed job card (Logs / Retry), compact rows for the rest.
- **Automations + Environments** (`Automations`, project tab): `RuleCard`s (redeploy dev after a session, nightly
  full test, milestone notification), From template / + Rule, execution log table; `EnvironmentCard`s (dev, prod
  with approval gate) and the "deploys are actions, never prompt text" note.
- **History & undo** (`History`): entity-type + project selects; version list of the selected entity; diff between
  two versions with actor/time/event id and **Revert to vN** (creates a new version); `UndoPreview` card for "undo by
  actor / time range" — conflicting later owner edits stay unchecked with a yellow notice.
- **Node detail · Resources** (`NodeResources`): node header (arch/cores/RAM/GPU tag, runtimes, `run_user: root`
  pill, Cordon/Drain) + node tabs (Overview, Resources, Devices & GPUs, Runs, Terminals, Settings); legend; table of
  `ResourceStack` rows for CPU, Memory, Disk, PIDs with Total, Reserve, Allocatable, Requested, Used, Per-run max
  (editable cells; a changed cell gets an orange border, Save shows the count); GPU table (`GpuRow`) with the VRAM
  enforcement note; sessions on the node with requests / limits / used per resource.

## 6. Behaviour rules
- Phone width 390 px: no horizontal page scroll; tables and kanban scroll inside their own box.
- Touch targets ≥ 44 px on phone; focus rings visible (2 px `--ac` outline, offset 2).
- Numbers, ids, paths, commands, token counts always mono.
- Relative times ("12 min") with absolute time in `title`.
- Destructive actions (Stop run, Drain, Delete) confirm in a dialog naming the object.
- Empty states say what will appear and offer the one next action (e.g. Inbox empty: "Agents need nothing from you
  right now").
- Skeletons for loading; errors inline with retry.

## Palette rule (owner 2026-11-24)
Orange is the brand/accent family; **no purple or violet anywhere** (tokens, charts, illustrations). Orange = "needs you / primary"; status colours stay distinguishable by hue and lightness (blue, yellow, teal, green, red, gray).

## Containers tab (SPEC §17.28, added 2026-11-25, drawn: `Containers`)
Drawn as a project tab (`ProjectTabs` gains **Containers** after Workbench): summary line (counts, image/volume
disk), node filter chips, **Prune…** (primary); `ContainerTable` grouped by kind with group header rows; the orphaned
test-stack row has an accent left edge, 8 % accent tint and the pill "orphaned · auto-stop in 2h"; `ImageLineage`
table (base → project image, current pill, digest, node, size, last used, rebuild/delete) and Volumes table (kind tag,
size, last used). `PrunePreview` dialog via Tweak `prune`. The node page "Docker" variant was not drawn: reuse the same
table filtered by node plus an "Unmanaged" read-only group (no row actions, gray pill "unmanaged").
Project → Containers: grouped table by kind (run, test stack, environment, browser, terminal, MCP install) with
node, image, state pill, uptime, CPU/RAM meters, ports, created_by; row actions logs / terminal / stop / restart /
remove; orphaned rows flagged with the accent. Below: Images (lineage base → project image, digest, size, last used,
rebuild / delete) and Volumes (kind, size, last used). Node page gets the same in a "Docker" section, with an
"Unmanaged" read-only group. Prune buttons open a preview of what will be removed, then run as a Job.

## Run monitor panel (SPEC §17.29, added 2026-11-25, drawn: `RunLive`, `RunLivePhone`)
Drawn as the run tab **Live** (Transcript · Artifacts · Live · Usage & versions) rather than a narrow side panel:
`RunControlBar` under the tabs; transcript left with the `SteerEvent` and the owner's audited kill shown as an owner
tool row (accent diamond), `SteerInput` at the bottom (accent border); right column: `ResourceMeter`s with a request
marker (2 px accent tick) and "used / request / limit" values, `ProcessTree`, then a 2×2 grid (background jobs,
listening ports with **Open preview**, child containers with stop + link to Containers, browser session view/close),
and "Now" (current tool call, subagent pills, open files, disk written). Phone: control card (Pause / Stop / Kill,
time ±30, CPU/RAM bars), compact process list with kill, ports with Open preview, last steer event, steer input
pinned above the keyboard.
Run page right panel (tab "Live" next to Artifacts): process tree (mono, CPU/RSS columns, kill button per row),
background jobs, listening ports with "Open preview" links, child containers (from the Containers tab), browser
sessions, current tool call + active subagents, resource meters vs requests/limits. Control bar at the top: Pause /
Resume, Stop gracefully, Kill, Time limit (+30 min / −), Limits (CPU/RAM sliders within node max), and a **Steer**
input ("Send a note to the running agent") — the note appears in the transcript as an owner event (accent border).

## Packages (SPEC §17.32, added 2026-11-26, not drawn yet)
Settings → Packages and Project → Settings → Packages: top bar with nixpkgs revision chip (+ "Update…" opening a diff
preview) and store usage meter; search field with results (name, version, description, size, Install ▾ scope);
installed table (name, version, scope, size, installed by + task link, node status dots, actions upgrade/pin/remove);
"Pending approvals" cards from agents (package, version, size, task, Approve/Reject) highlighted with the accent;
"Collect garbage" button runs a Job. Node page: store usage + convergence state per scope.

## Danger zone switches (decision 51, added 2026-11-26)
Settings → Security → Danger zone: card with `--red` border/tint, two toggles (Controllers may approve gated actions;
Controllers may change security settings), warning text in bold red ("Dangerous: a prompt-injected or misbehaving
agent could approve deploys, open the network or run as root without you"), duration select (1 h default, 8 h,
until turned off), password prompt on enable. While on: persistent red banner under the top bar on every page with
the remaining time and a "Turn off" button.

## Settings → Git (SPEC §17.33, added 2026-11-26, not drawn yet)
Providers table (name, type builtin/generic/gitea, capability badges: repos · scoped tokens · PRs · webhooks, status,
Test connection); Add provider drawer with type-dependent fields and vault pickers; Deploy keys section per project
(public key in mono with Copy, fingerprint, Rotate); known_hosts fingerprints with Accept/Revoke. Repos tab shows
each repo's provider and greys out features the provider lacks (e.g. PR mode) with a tooltip.
