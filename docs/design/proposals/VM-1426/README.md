# VM-1426 — Project page review: which tabs stay, merge or move (design proposal)

Owner request 2026-12-09: the project page has extra tabs, and some of its pages are uncomfortable to use. This
proposal reviews all 15 tabs on a project of real size. It proposes **7 tabs with no "More"** and redraws the three
most awkward pages: **Lanes**, **Milestones** and **Board**. It also covers the frame (header + tab bar), plus the
Controller/Chats merge, the Automation tab and Settings › Repos & Git. No product code changes here.

## How the review was done
- `tools/seed-big.mjs` seeds a throwaway master with a project built from `vibem` CLI exports of this project:
  1,302 tasks, 19 milestones, 3 open lanes + 9 closed, 50+ runs, memory entries, 2 repos, 1 pipeline, 2 rules,
  2 runbooks, 3 chats and 2 owner checks in the inbox. The node is unreachable, as on a real day, and the scheduler
  is off. `tools/shoot.mjs app …` screenshots each tab at 1280×800 and 390×844, plus a full-height capture when the
  page scrolls.
- **Today's screenshots** are attached to VM-1426 as `VM-1426-current-<tab>-desktop|phone[-full].png` (58 files).
  These include the Board's List and Lanes views and Settings › Git / Integrations. They are the "before" pictures.
- **Artboards** (`01…09-*.html`, built by `python3 build.py` from `kit.css` + `project.css`) are the "after"
  pictures. Each "after" artboard starts with a red dashed **Today:** box that states the measured problem. Their
  screenshots are attached as `VM-1426-<artboard>-1280|390.png`.
- **"Usage"** below is inferred from the data the project holds and from how the owner and the controllers work
  (the inbox, the controller chat, lanes plans). VibeMachine records no click analytics.

## Per-tab findings (today)

| # | Tab | Used for / how much | Duplicates | Concrete problems |
|---|---|---|---|---|
| 1 | **Controller** (default) | Daily: the owner's main channel to the project. | Same chat UI as Chats. | Fine at 1280. On a phone the 380 px header leaves ~400 px for the conversation. |
| 2 | **Board** (39) | Daily: 1,302 tasks, three views (Kanban, Lanes, List). | Lane strip = Lanes tab = Board › Lanes view. Milestone select = Milestones tab. | ~180 px of controls above the first card: lane strip, view switch, search, 5 selects, 2 toggles. Phone: the first card starts at **700 px**. Done shows all 1,263 cards. The lane strip cuts lane names at 1280. |
| 3 | **Milestones** | Weekly: progress and pace of 19 milestones. | Board's milestone filter; per-milestone task lists. | 180–200 px cards: **4,102 px** at 1280, **5,256 px** on a phone. The default sort "Progress ↓" puts five **finished** milestones first; the current M5 comes tenth. Each card repeats the full acceptance text plus "Tasks / Details". Five 100 % milestones say "open · Acceptance not checked yet" and offer no action to check them. |
| 4 | **Lanes** | When lanes change (a few times a week, mostly through the controller). | Board lane strip + Board › Lanes view show the same lanes. | Every lane is an always-open form (name, model, node, owned-paths textarea, Save) above its **full** task list (43 rows for lane Z, done included): **3,928 px** for 3 lanes at 1280, **5,950 px** on a phone. The state that matters ("no actionable task: waits for VM-1219") is one grey line. |
| 5 | **Runs** (4 live) | Daily. | Header "Running:" line; global Jobs. | Good table at 1280. Phone cards are fine; the header pushes the list to ~490 px. |
| 6 | **Inbox** (2) | Rarely here: the owner answers in the global Inbox (badge 10 in the sidebar). | **Global Inbox** with the project filter, which already groups by project. | A second place to answer the same items, with the same toolbar and chips. |
| 7 | **Chats** | Occasionally (3 chats). | Controller is also a chat. | Opens on an empty "Pick a chat" pane: ~900 px of nothing at 1280. Two chat UIs with different chrome. |
| 8 | **Workbench** | Occasionally (needs a ready node). | — | OK. With the node unreachable it shows two different empty boxes. |
| 9 | **Containers** (More) | Rarely: cleanup. | Node page › Containers; it is about the same workspace as Workbench. | A whole tab for one empty state while the node is unreachable. |
| 10 | **Memory** | Weekly: the owner reads decisions; agents write. | — | Good on desktop. On a phone the chip row wraps to 3 rows and the list starts at ~690 px. |
| 11 | **Repos** (More) | Rarely: setup. | **Settings › Git** (commit identity) and Integrations › Git edit the same git setup. | Two 500 px cards; the remote, branches, mirrors and the integration mode are spread across the card. |
| 12 | **Pipelines** (More) | Rarely (1 pipeline). | Global **Pipelines** in the sidebar. | One row on a full page. |
| 13 | **Automations** (More) | Rarely (2 rules). | — | Schedules hide below the rules. They are a different thing with no tab of their own. |
| 14 | **Runbooks** (More) | Rarely (2 runbooks). | Workshop Runbooks tab. | Two cards on a full page. |
| 15 | **Settings** | Setup, a few times a month. | Repos (above). | 11 sections, fine. |

**Frame (every tab):** the global scheduler banner, the project header (name, pencil, pin, status, meta, Pause, Run
now), the "Running: … unreachable" line, then 10 tabs + More. That is **236 px** at 1280. On a phone it is **~380 px**,
and the pencil, pin, meta and running lines sit *below* the tab row, so every tab's content starts at 380–490 px. On
a phone the tab row scrolls 10 tabs and hides "More". The project's open inbox items only show as a tab counter.

### The three most awkward pages
1. **Lanes**: a settings form repeated per lane above full task lists. It is the longest page (5,950 px on a phone), and
   lanes have three homes.
2. **Milestones**: very long, sorted to show finished work first, with no action on the "nothing left" milestones.
3. **Board**: the busiest daily page, but the toolbar and lane strip take the first screen on a phone.

## Target structure: 7 tabs, no "More" (`01-tab-map.html`)

| Tab | Holds | From today |
|---|---|---|
| **Controller** (default) | Controller chat + a side list of manual **Chats** (controller pinned first, "New chat") | Controller, Chats |
| **Board** | Views **Kanban · List · Lanes · Milestones**; lane settings in a **LaneDrawer**; milestone details expand in place | Board, Lanes, Milestones |
| **Runs** | Unchanged | Runs |
| **Workbench** | **Files · Terminal · Browser · Containers** | Workbench, Containers |
| **Memory** | Unchanged (on a phone the kind chips fold into one select) | Memory |
| **Automation** | **Pipelines · Rules · Schedules · Runbooks** on one page | Pipelines, Automations (+ Schedules), Runbooks |
| **Settings** | + a **Repos & Git** section (repo rows + commit identity) | Settings, Repos, Settings › Git |
| *(header)* | **Needs you · N** button → `/inbox?project=<slug>` | Inbox tab |

**Why:**
- A tab is a place the owner works every day or week. Setup that changes a few times a month goes into Settings.
- Each object gets one home. Lanes were edited on one page and shown on two others. The project Inbox repeated the
  global one with a filter.
- Things that run by themselves are one area. They were four tabs with 1–2 rows each.
- Lanes and Milestones are views of the same tasks. Under the Board they share its search and its task drawer.

**Nothing is lost.** Every function moves, and none is removed:
- Lane create, close, show closed, order, policy, wait-for-merge, add/remove task, paths, model, node, name, why and
  max lanes → Board › Lanes plus the LaneDrawer.
- Milestone create, sort, dependency graph, details, acceptance and tasks → Board › Milestones.
- Inbox → the global Inbox with the project filter, reached from the header button. It keeps the count and every
  answer path.
- Chats → the Controller side list (`?chat=<id>`).
- Containers → Workbench › Containers.
- Repos → Settings › Repos & Git.
- Pipelines, rules, schedules, runbooks and the execution log → Automation.

**Old URLs redirect** (bookmarks, notifications, links in tasks and memory):
- `/projects/:slug/lanes` → `board?view=lanes`
- `…/milestones` → `board?view=milestones`
- `…/inbox` → `/inbox?project=:slug`
- `…/chats/:id` → `controller?chat=:id`
- `…/containers` → `workbench/containers`
- `…/repos` → `settings/repos`
- `…/pipelines|automations|runbooks` → `automation#pipelines|rules|runbooks`

The first visit through an old URL shows a one-time "moved" toast (artboard 09).

**Workshops** (VM-712) keep their own set: Chat · Files · Terminal · Runbooks · Memory · Settings, with More. Only the
same moves apply there: Containers → Files/Workbench, Repos → Settings, Automations/Runbooks → Automation.

## Artboards

| File | What it shows |
|---|---|
| `01-tab-map.html` | Today's 15 tabs → the 7 proposed, the rules, and today's measurements vs the drawn ones |
| `02-board-kanban.html` | **New frame** + Board › Kanban. Desktop: compact header with **Needs you 2**, one-line running status, 7 tabs, one toolbar row (view · search · Filters 2 · + Task), active filters as removable chips (the lane strip becomes "Lanes: 3 open ▾"), Done limited to the last 7 days. Phone: header ~125 px, a ⋮ menu for rename/pin/slug, a full-width view switch, search + filter + add icons, a column switch; the first card at ~390 px |
| `03-board-lanes.html` | **Lanes, after:** one swimlane per open lane with a compact header (key, name, state, progress bar, done/total, order policy, **Settings**, ⋮), the blocker line ("waits for VM-1219 · Open"), Kanban columns per lane (done folded to "+ 38 more"), ordered lanes as a numbered drag list with the next task highlighted and "Add a task…", closed lanes folded into one line. Phone: columns stack, empty ones are hidden |
| `04-lane-drawer.html` | **LaneDrawer** (new): every lane setting from the old Lanes tab — name, preferred model/node, owned paths (with an overlap check line), order (Unordered/Ordered + policy), why independent — with Save / Cancel / Close lane…. 420 px side drawer at 1280; full-screen sheet on a phone |
| `05-board-milestones.html` | **Milestones, after:** a dense table (key, name + one status line, stacked progress, "done by" pace, status) grouped **Current** → **Open, work left** (plan order, drag to reorder) → **Nothing left — check acceptance** (with **Check…**) → **Done** (collapsed). The current row expands in place to its acceptance + Tasks / Details / Check acceptance…. Default sort: plan order. Dependency graph stays one click away. ~1,050 px instead of 4,102 |
| `06-controller-chats.html` | Controller with the **ChatList**: the controller pinned, the Chats under it with "New"; a non-Latin chat title cut cleanly. Phone: a **ChatSwitcher** select ("Controller · 4 chats") + "New" instead of the list; the transcript filter becomes a select |
| `07-automation.html` | **Automation:** sections Pipelines / Rules / Schedules / Runbooks, one 48 px **AutomationRow** each (icon, name + summary, trigger, last run, on/off switch or Run, ⋮), section counts, a one-line empty state with examples, the execution log link. A section switch on desktop |
| `08-settings-repos.html` | Settings › **Repos & Git**: repo rows (name, role, remote, branches, path, integration mode, mirrors, Edit/Remove) above the commit identity card |
| `09-states.html` | Loading (board skeleton under a live header), load error with Retry, the one-time "moved" toast, Workbench › Containers with an unreachable node, empty Board / Lanes / Milestones views with their one next action, a long Ukrainian project name in a paused, idle header, and the phone header menu |

All artboards are responsive: the same file is the 1280 px and the 390 px artboard, with no horizontal scrolling at
390 (checked by `shoot.mjs`). Dark is drawn; light follows `prefers-color-scheme` through the same tokens.

## Components
- **Reused:** shell/sidebar, `StatusPill`/`Pill`, `Button` (primary one per view), `Segmented`, `Tag`, lane key
  badge, task card, `LaneOrder` (drag list), card/section header, `EmptyState`, `Notice`, skeleton, settings subnav,
  the transcript, the composer.
- **New:**
  - `ProjectHeader` (compact) with `NeedsYouButton` (inbox icon + count → filtered Inbox; hidden at 0) and
    `ProjectStatusLine` (one line: running, offline node, research/design; it scrolls sideways on a phone).
  - `ProjectMenu` (phone ⋮: Rename, Pin/Unpin, Copy slug).
  - `BoardToolbar` (view switch · search · `FiltersButton` with a count · add) and `FilterChips`.
  - `Swimlane` (Board › Lanes) and `LaneDrawer`.
  - `MilestoneTable` with groups, `MilestoneRow` (expandable) and a stacked progress bar.
  - `ChatList` / `ChatSwitcher`.
  - `AutomationSection` / `AutomationRow`.
  - `MovedToast`.

## Open questions (one inbox proposal to the owner)
1. **Adopt the 7-tab structure?**
   - a) As drawn (recommended).
   - b) As drawn, but **Lanes keeps its own tab** (8 tabs), in the new compact form (artboards 03/04). VM-1014
     (owner, 2026-12-06) asked for a "Lanes tab" with every lane setting. Option a keeps every setting but moves them
     to Board › Lanes + LaneDrawer.
   - c) No restructure: only fix the three pages in place (Lanes, Milestones, Board toolbar + frame).
2. *Answered by assumption, the owner may override in the same item:*
   - The tab label stays "Controller", not "Chat", although it lists chats too.
   - Board › Done shows the last 7 days by default.
   - Milestones default to plan order.

## Implementation (drafted in backlog, confirmed by the owner's answer)
Drafted in backlog (P2) as VM-1440…1447, labelled `web, ux, project-tabs` in milestone M23. Each task updates DESIGN.md
`ProjectTabs`, SPEC §14, DECISIONS (it supersedes the VM-1144 "More" row) and `e2e/affected.json` for what it moves.

1. **VM-1440** — Project frame: compact header, Needs-you button, status line, phone menu, 7 tabs, old-URL redirects + moved toast.
2. **VM-1441** — Board toolbar: one row, Filters popover + chips, lane strip → chip, phone column switch, Done last 7 days.
3. **VM-1442** — Board › Lanes view: swimlanes + LaneDrawer (all of LanesTab), closed lanes folded; Lanes tab removed.
4. **VM-1443** — Board › Milestones view: grouped dense table, expand in place, check-acceptance action; Milestones tab removed.
5. **VM-1444** — Controller + Chats: ChatList / ChatSwitcher, `?chat=` URLs; Chats tab removed.
6. **VM-1445** — Automation tab: Pipelines, Rules, Schedules, Runbooks on one page.
7. **VM-1446** — Settings › Repos & Git: Repos page + commit identity in one section; Repos tab removed.
8. **VM-1447** — Workbench › Containers sub-view; Containers tab removed; workshop tab set aligned.

Order: VM-1440 → VM-1441 → VM-1442 / VM-1443 (depends_on set). VM-1444–1447 depend only on VM-1440.
