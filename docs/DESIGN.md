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
| `CommandPalette` | Ctrl K: search + actions (`vibem`-like verbs) |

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

Not drawn yet (build from the same components): Activity page (the dashboard feed full-width with filters),
Projects list (table: status, current task, last run, today's tokens), Milestones, Chats (Controller layout without
right panel), Memory (list + markdown viewer), Repos, global Settings (same sub-nav pattern), Search results,
Login (centered card, password only, shown only outside trusted networks), Global controller (Controller layout,
scope "global").
Workbench (SPEC §14.1): project tab + side pane with three sub-tabs — Browser (URL bar, tabs, live view, "take
control / hand back" toggle, agent-activity indicator), Files (tree + search left, viewer right: code, markdown,
image viewer with zoom/compare, PDF, diff), Terminal (xterm tabs, node/environment picker, reconnect state). Same
tokens and components; phone: one sub-tab at a time, terminal with an extra key row (Esc, Tab, Ctrl, arrows).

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
