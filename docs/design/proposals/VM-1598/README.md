# VM-1598 — Phone UX analysis (Pixel 8 Pro): content gets most of the screen

Owner request 2026-12-11: *"On a Pixel 8 Pro the tasks are not visible: most of the screen is taken by everything
except the tasks."* This folder holds the measurements of today's phone UI, the causes, and a phone layout proposal
with target numbers and an ordered list of implementation tasks for approval. No product code changes here.

**In short:** on the Board at 448×998 the first task card starts at **494 px**, and only **3 of 37** To do cards fit
(45 % of the screen). The cause is a stack of bars that never collapse: app bar 53, scheduler banner 55, the sticky
project block 141 (name row, "Running" line, tabs), then view switch 48, search row 40, lanes strip 36, column tabs
46 and 95 px of gaps. The Kanban column scrolls inside a fixed box, so scrolling never gives the cards more room. The
proposal replaces all of this with **one 48 px top bar, one 28 px status strip and one toolbar row**, all of which
hide on scroll. The board becomes a **grouped single-column list**. Result: the first card at **213 px**, **7 cards**
fully visible (9 after scrolling), and **≥ 72 %** of the screen is content on every list, board and chat screen.

## How it was measured
- A throwaway master seeded with `scripts/seed-ui.mjs` (5 projects incl. a long Cyrillic name, open inbox items of
  every kind, live runs, nodes). On top of it, VM-1426's `tools/seed-big.mjs` adds a VibeMachine project built from
  `vibem` CLI exports of this project: 1,598 tasks (1 in progress, 1 review, 37 to do, 1,416 done), 23 milestones,
  38 lanes (1 open), 300 runs (3 live), 300 memory entries, a controller chat, 3 chats, repos, pipelines and
  automations. `tools/seed-phone.mjs` reopens 6 of its inbox items. The node is unreachable and the scheduler is off,
  as on an ordinary day (the scheduler banner is listed separately below, so it can be subtracted).
- `tools/measure.mjs` opens 19 screens with Playwright (Chromium, touch, dark) at **448×998** (Pixel 8 Pro, Chrome,
  URL bar scrolled away), **448×920** (URL bar shown; also roughly the installed PWA with Android's system bars),
  **412×915** and **390×844**, plus the board in landscape (**998×448**). For each screen it records:
  - **chrome** = everything from the top of the screen to the first content item (shell bars, banners, project
    header, tabs, toolbars, group headers, gaps), plus a chat composer and the bottom nav;
  - **content** = from the first item (task card, inbox item, run row, message) down to the bottom nav, in px and
    as % of the screen height;
  - **items** = content items fully visible / total in the list;
  - **after scroll** = the content share once the page is scrolled (what stays sticky);
  - tap targets under 44 px in the first viewport and any horizontal overflow (none found).
- The PWA uses the same layout as Chrome (only the install button reads `display-mode`). Its viewport sits between
  448×920 and 448×998, depending on Android's navigation bar.
- Data: `today/measurements.json` (every number below), `today/*-448x998.png` (each screen on the owner's phone),
  `today/*-998x448.png` (landscape), `today/contact-<viewport>.png` (all screens per viewport, each with its
  numbers). All 80 individual screenshots are attached to the task.

## Measurements (today)
Per cell: chrome px · **content %** · items fully visible / total.

| Screen | 448×998 | 448×920 | 412×915 | 390×844 | 448×998 after scroll |
|---|---|---|---|---|---|
| Dashboard | 278 · **72 %** · 5/21 | 278 · **70 %** · 5/21 | 278 · **70 %** · 4/21 | 278 · **67 %** · 4/21 | 84 % |
| Inbox | 540 · **46 %** · 1/14 | 540 · **41 %** · 1/14 | 577 · **37 %** · 1/14 | 577 · **32 %** · 0/14 | 89 % |
| Inbox of a project ("Needs you") | 596 · **40 %** · 1/6 | 596 · **35 %** · 1/6 | 633 · **31 %** · 0/6 | 633 · **25 %** · 0/6 | 89 % |
| Projects | 273 · **73 %** · 4/5 | 273 · **70 %** · 4/5 | 273 · **70 %** · 4/5 | 273 · **68 %** · 3/5 | 89 % |
| Project › Controller | 637 · **36 %** · 6/6 | 637 · **31 %** · 6/6 | 653 · **29 %** · 6/6 | 585 · **31 %** · 6/6 | 36 % (does not scroll) |
| **Board › Kanban** | 547 · **45 %** · **3/37** | 547 · **41 %** · 3/37 | 547 · **40 %** · 3/37 | 567 · **33 %** · **2/37** | **45 % (does not scroll)** |
| Board › List | 483 · **52 %** · 4/1455 | 483 · **48 %** · 4/1455 | 483 · **47 %** · 4/1455 | 503 · **40 %** · 3/1455 | 70 % |
| Board › Lanes | 721 · **28 %** · 3/14 | 721 · **22 %** · 2/14 | 721 · **21 %** · 2/14 | 741 · **12 %** · 1/14 | 70 % |
| Board › Milestones | 531 · **47 %** · 3/20 | 531 · **42 %** · 2/20 | 583 · **36 %** · 1/20 | 603 · **29 %** · 0/20 | 70 % |
| Task drawer (content = Fields) | 351 · **65 %** | 351 · **62 %** | 351 · **62 %** | 351 · **58 %** | – |
| Runs | 438 · **56 %** · 6/50 | 438 · **52 %** · 5/50 | 438 · **52 %** · 4/50 | 458 · **46 %** · 3/50 | 70 % |
| **Run page** (transcript) | 892 · **11 %** | 892 · **3 %** | 892 · **2 %** | 844 · **0 %** | 70 % |
| Memory | 561 · **44 %** · 7/31 | 561 · **39 %** · 6/31 | 611 · **33 %** · 5/31 | 648 · **23 %** · 3/31 | 70 % |
| Workbench | 486 · **51 %** | 486 · **47 %** | 486 · **47 %** | 506 · **40 %** | 51 % (does not scroll) |
| Automation | 326 · **67 %** | 326 · **65 %** | 326 · **64 %** | 346 · **59 %** | 70 % |
| Project › Settings | 438 · **56 %** | 438 · **52 %** | 438 · **52 %** | 458 · **46 %** | 70 % |
| Global controller | 393 · **61 %** · 7/7 | 393 · **57 %** · 7/7 | 409 · **55 %** · 7/7 | 409 · **52 %** · 7/7 | 61 % (does not scroll) |
| Nodes | 272 · **73 %** · 3/3 | 272 · **70 %** · 3/3 | 272 · **70 %** · 3/3 | 272 · **68 %** · 2/3 | 73 % |
| Settings | 367 · **63 %** | 367 · **60 %** | 367 · **60 %** | 385 · **54 %** | 89 % |
| Board › Kanban, landscape 998×448 | 402 · **10 %** · **0/850** | | | | |
| Board › List, landscape | 352 · **21 %** · 1/1455 | | | | |
| Task drawer, landscape | 303 · **32 %** | | | | |

Every project tab pays the same **273 px** before its own content: app bar 53 + scheduler banner 55 + padding 12 +
name row 44 + "Running" line 32 + tabs 45 + gaps 32. Without the scheduler banner it is still 218 px. The project
tabs stay sticky after scrolling (141 px), which is why no project screen gets past 70 % even when scrolled.

### The board, in numbers (448×998)
| Bar | px | from the top |
|---|---|---|
| App top bar ("VibeMachine", search, health, live) | 53 | 0 |
| Scheduler banner ("Scheduler is off … Turn on", 2 lines) | 55 | 53 |
| Padding | 12 | 108 |
| Project name row (name again, Needs you, Pause, Run, ⋮) | 44 | 120 |
| "Running: test run · 3 runs: node … unreachable" line (text overlaps, see below) | 32 + 8 gaps | 168 |
| Project tabs (7, the row scrolls; "Memory" is cut) | 45 | 204 |
| Gap | 24 | 249 |
| View switch Kanban / List / Lanes / Milestones | 48 | 273 |
| Search · Filters · Board · + | 40 + 8 gap | 329 |
| "Lanes: 1 open" strip | 36 + 12 gap | 381 |
| Column tabs To do 37 / In progress 1 / Review 1 / Done 1416 | 46 + 12 gap | 429 |
| Column frame and padding | 19 | 475 |
| **First card** | 108–126 per card | **494** |
| Bottom nav | 53 | 945 |

That leaves 451 px for cards. A "comfortable" card is 108–126 px tall (key row, three-line title, meta row), so
**3 cards** fit, and the 4th is cut. The column is a fixed-height box that scrolls by itself (the page does not
scroll), so all 494 px of chrome stay on screen while you scroll the tasks. At 390×844 it is 2 cards (33 %). In
landscape the desktop layout applies (width ≥ 768): the card tops start at 402 of 448 px, and no card is whole.

### Other screens, where the room goes (448×998)
- **Inbox**: counts row 44, Show segmented 48, Project + Sort 44, Status 44, type chips 48, plus gaps = 334 px of
  filters. Then a project group header 61 and a two-line task group header 75. The first question starts at 487 px.
  The project's "Needs you" view adds an "Active filters" row (first item at 543 px).
- **Project controller**: project block 141, chat picker 44, session bar 53 (state, context, filter select, ⋯), red
  "Node offline" line 48, composer with a two-line hint 149. The conversation gets 362 px.
- **Run page**: project block 141, run header 84, facts 86, red unreachable line 35, time bar 18, tabs 48, read-only
  banner 70, filter chips 44 and the composer with a three-line hint 176. The transcript gets ~106 px; at 390×844,
  nothing.
- **Task drawer** (already full screen on phones): the 7 action buttons wrap into 4 rows (218 px), then a 14-row
  field table (392 px). The description starts at ~780 px.
- **Board › Lanes**: lane controls (lanes-off text, max-lanes note, "Allow lanes…") 115, lane card header 81, the
  "no actionable task" warning 48, then the group label. The first task starts at 668 px.
- **Memory**: search 44, kind chips that wrap to two rows (46 + 44), hint line 17, Superseded / Export / New 44, sort
  row 44. The first entry starts at 508 px.

## Causes, ranked by impact
| # | Cause | Where | Cost at 448×998 |
|---|---|---|---|
| 1 | **Stacked chrome that never collapses**: the app bar, then the project block with the name said a second time, a status line and tabs, all sticky. | every project tab | 194 px always on screen (218 incl. padding) |
| 2 | **Kanban columns scroll inside a fixed box**, so scrolling never hides anything; the board cannot get more room. | Board › Kanban | content stuck at 45 % |
| 3 | **Toolbars stacked as full-width rows** instead of one row + a sheet: view switch, search row, lanes strip, column tabs (Board); four filter rows + chips (Inbox); chips wrapping to two rows (Memory); lane controls (Lanes). | Board, Inbox, Memory, Lanes, Runs | 170–334 px per screen |
| 4 | **Banners and status lines that each take their own row**: the scheduler banner (2 lines, 55 px), the "Running" line, "Node offline" lines in the chat card and the run page, the read-only banner, composer hints. Several say the same thing (node offline appears 3 times on the run page). | all project pages, chat, run | 55–200 px |
| 5 | **Tall cards on phones**: "comfortable" task cards are 108–126 px; a phone shows 3. | Board, Lanes | 3 cards instead of 6–7 |
| 6 | **Always-expanded composers** with the hint text: 149 px (controller) and 176 px (run page). | chats, run page | ~100 px each |
| 7 | **Actions as rows of buttons** in the task drawer (4 rows) instead of one bar + a menu. | task drawer | 218 px |
| 8 | **Landscape gets the desktop layout** (width ≥ 768 px) on a 448 px tall screen. | Board landscape | 0 cards |
| 9 | Grouping headers 2 lines tall (Inbox project + task headers). | Inbox | 136 px |
| 10 | Small things: tap targets under 44 px in the first viewport (card ⋮ 28 px; 15 on the board, 16 in the drawer, 12 on Projects); the project name cut to "VibeMac…" at 390 px because the header holds 4 buttons; the tab row hides "Memory/Automation/Settings" off-screen. | several | — |

**A bug found on the way** (not a layout choice): at ≤ 448 px the project "Running" line draws the node-down text
("… unreachable · last seen 7 min ago") under the "research running · design running" toggle, so the two texts
overlap (visible on every project tab screenshot). Filed as **VM-1612** (backlog, M23).

## Proposal
One frame for every phone page, and one rule for every page toolbar. Artboards (each starts with the measured
**Today** drawing, red, next to the **Proposed** screen, green):

| Artboard | What it shows |
|---|---|
| `01-frame.html` | The phone frame: top bar, status strip, collapse on scroll, Section sheet, Status sheet, project ⋮ menu, global pages; variant B (project bottom nav) for Q1 |
| `02-board.html` | Board as a grouped list: first viewport, scrolled, 390×844, View sheet, Filters sheet, card ⋮ sheet, swipe (Q3), landscape today vs proposed |
| `03-task-drawer.html` | Task drawer as a full-screen sheet with an action bar; further down; ⋯ sheet; long Cyrillic title |
| `04-inbox.html` | Inbox with one toolbar row; Filter and sort sheet; project inbox; Cyrillic + urgent; empty |
| `05-chat-and-run.html` | Project controller (collapsed composer, typing with keyboard, Chats sheet) and the run page |
| `06-other-screens.html` | Runs, Memory, Board › Lanes, Board › Milestones, Dashboard |
| `07-states.html` | Loading, empty, no match, error + reconnecting, danger switch + draining with a long Cyrillic name, Done group opened |

Build: `python3 docs/design/proposals/VM-1598/build.py` (inlines `phone.css`; icons from the VM-1426 kit).
Screenshots at 1280 and 390 px and of each frame are attached to the task.

### 1. The frame (all phone pages, `01-frame.html`)
- **One top bar, 48 px.** On project pages: back · project name with the current section and its count under it
  ("Board 39 ▾") · **Needs you N** · ⋮. Tapping the title opens the **Section sheet**, which lists the 7 sections of
  VM-1440 with counts and switches to other projects. This replaces the 45 px tab row and the second name row. Pause
  and Run now (with its mode) move to the ⋮ **project menu**. On global pages: title · search · health (a dot) · ⋮.
  The "live" pill goes away: the strip says "Reconnecting…" when the connection is down.
- **One status strip, 28 px, only when something is unusual.** Scheduler off, node offline, draining, N running,
  reconnecting, update available, the chat's context size, a run's read-only state: coloured dots and short words on
  one line, never wrapping, no buttons. Tapping it opens the **Status sheet** with the full text and each action
  (Turn on, Open node, the runs). A **danger switch** keeps its own red strip that is always shown (`07-states`).
- **Collapse on scroll.** Scrolling down hides the top bar, the strip and the page toolbar; scrolling up brings them
  back (like Chrome's URL bar). Only the page's own sticky line stays (the board's status picker, the run's tabs). The
  page (`#main`) is the one scroll container on phones: no inner scroll boxes.
- **Bottom nav** stays as it is (56 px with the safe area), and hides while the keyboard is up.
- Applies below 768 px wide, and also to touch screens less than 500 px tall (phones in landscape).

### 2. Board (`02-board.html`)
- **One toolbar row (48 px)**: View ▾ (Kanban / List / Lanes / Milestones and the card density, in the **View
  sheet**) · search with the count inside · Filters (with the number that are on) · +. The lanes strip, milestone
  select, Board settings and every other filter move into the **Filters sheet**; filters that are on show as a
  32 px chip line under the toolbar.
- **Kanban on a phone = one column grouped by status**, in the order of what moves: **In progress, Review, To do,
  Done** (Done folded: "Show last 20", then "Older…"). A **status picker** (chips with counts) under the toolbar jumps
  to a group and stays sticky while scrolling, marking the group in view. The page scrolls; columns do not.
- **Compact cards on phones**: priority + title (2 lines), then key · milestone · type · lane / run state (60–78 px).
  The live run and review state show as a coloured left edge. Card ⋮ gets a 44 px target and opens the **Move/Run
  sheet**, which long press also opens. Optional **swipe** (Q3): right = next status, left = Move… sheet, with undo.
- **Landscape** (touch, height < 500): rail + one 48 px bar + strip, four columns side by side, ≥ 3 cards per column.

### 3. Task drawer (`03-task-drawer.html`)
Full-screen sheet: header 52 px (back, key, status, open as a page, edit, ⋯). Then the title, the key facts as one
wrap of chips (priority + type, milestone, lane, source, attempts, mode), description, acceptance, handoff and notes.
The long tail (all 14 fields, runs, attachments, dependencies, history) comes as 48 px rows that open in place. A
sticky **action bar (60 px)** holds the primary action for the status (ready → Run now…, Start; in progress → Open
run, Review; review → Approve…) and ⋯ for the rest (Mark done, Back to backlog, Block, Pause after this, Model
override, Copy link, Cancel task in red).

### 4. Inbox (`04-inbox.html`)
One toolbar row: **Needs me · FYI · All** with counts, plus one Filters button (project, status, types with counts,
sort, select) that opens a sheet. Group headers become one 36 px line ("project · task key title"). From the
project header's **Needs you**, the project filter shows as a removable chip, and the top bar keeps the project.

### 5. Controller chat and run page (`05-chat-and-run.html`)
- **Controller**: the title shows the section and the session state ("Controller · sleeping ▾"); tapping it opens the
  **Chats sheet** (controller pinned, manual chats, New chat, show filter, model, restart). The node-offline line
  and the context size go into the strip. The **composer is one 56 px line** (+ · input · send) until focused; then
  it grows above the keyboard with attach, image and the model chip. The hint text is not shown on phones.
- **Run page**: the top bar is the run (back to Runs, name, mode · task · time, Stop). Offline and read-only go into
  the strip. The facts fold into one 36 px line that opens on tap. Tabs 40 px, sticky, with the filter as an icon.
  Composer as above.

### 6. Other screens (`06-other-screens.html`)
- **Runs**: All · Live · Failed segmented + Filters (mode, node) in one row; 76 px rows.
- **Memory**: search + kind select + ⋮ (Export, New, Superseded, sort) in one row; 56 px rows.
- **Board › Lanes**: lane settings and the lanes-off note go to the lane ⋮ and the View sheet; one 64 px lane card,
  then its tasks grouped.
- **Board › Milestones**: one 64 px row per milestone with progress; acceptance opens in place (no expanded current
  card at the top).
- **Dashboard, Projects, Nodes, Settings, Automation**: already ≥ 59 %; they get the frame (strip instead of the
  banner) and keep their layout.

### States (`07-states.html`)
Loading skeletons at the compact card height, so nothing jumps when data arrives. Empty project (Task, Open the
controller). Filters match nothing (chips + Clear). Load error with Retry while the strip says Reconnecting. A danger
switch with its red strip plus a draining strip. A long Cyrillic project name cut in the bar (in full in the Section
sheet). Long Cyrillic task titles wrap in the drawer and clamp to 2 lines on cards. No artboard scrolls sideways at
390 px.

## Target numbers
Measured the same way as today: `tools/measure.mjs` for the app, `tools/frames.mjs` for the artboards.

| Screen (448×998) | Today | Proposed (artboard) | Target |
|---|---|---|---|
| Board › Kanban: first card | 494 px | 213 px | **≤ 230 px** |
| Board › Kanban: cards fully visible | 3 | 7 (9 scrolled) | **≥ 6** (≥ 5 at 390×844; proposed 6) |
| Board › Kanban: content | 45 % | 73 % (85 % scrolled) | **≥ 70 %**, **≥ 85 % scrolled** |
| Inbox: first item | 487 px | 173 px | **≤ 200 px**, ≥ 2 question cards with answers |
| Project controller: conversation | 362 px · 36 % | 809 px · 81 % | **≥ 70 %** |
| Run page: transcript | ~106 px · 11 % | 731 px · 73 % | **≥ 60 %** |
| Task drawer: description starts | ~780 px | ~225 px | **≤ 260 px** |
| Runs / Memory / Lanes / Milestones: first item | 385–668 px | 131 px | **≤ 160 px** |
| Any list screen: content | 23–56 % | 72–81 % | **≥ 70 %** at 448×998, **≥ 65 %** at 390×844 |
| Chrome always on screen after scrolling (incl. bottom nav) | 247 px (302 with the scheduler banner) | 56 nav + the page's sticky line (≤ 48) | **≤ 110 px** |
| Board landscape 998×448: cards | 0 whole | ≥ 3 per column | **≥ 3 per column** |
| Tap targets in the first viewport | 15 under 44 px (board) | 0 | **0 under 44 px** |
| Horizontal page scroll | none | none | none |

## Implementation tasks (for approval; filed once the design is approved)
In order; each is one dev task with its e2e step in the area's `screens-*.spec.ts` (one flow step per area, per the
e2e rules), and its numbers checked with `tools/measure.mjs`.

| # | Task | Size | Depends on |
|---|---|---|---|
| 1 | **Phone frame: one top bar on project pages.** Merge the app bar and the project header row; Section sheet (7 sections with counts + other projects) replaces the tab row on phones; Pause/Run now/rename/pin in the ⋮ project menu; global pages get title · search · health · ⋮, no live pill. | L | — |
| 2 | **Status strip + Status sheet.** One 28 px line for scheduler off, node offline, draining, running, reconnecting, update, read-only, context; the sheet holds texts and actions; danger switches keep their own red strip. Replaces the scheduler banner, the "Running" line, the chat and run offline lines and the reconnect/update banners on phones. Fixes the overlap bug. | M | 1 |
| 3 | **Collapse on scroll.** One hook on `#main`: top bar, strip and page toolbar hide on scroll down and come back on scroll up; pages can mark one sticky line. `#main` is the only scroll container on phones. | M | 1, 2 |
| 4 | **Board on phones: grouped single-column Kanban.** Groups In progress → Review → To do → Done (folded, last 20 + Older…); a sticky status picker that jumps; the page scrolls (no column scroll box); one-row toolbar with the View sheet; lanes strip, milestone and Board settings into the Filters sheet; active-filter chip line. | L | 3 |
| 5 | **Compact task card on phones** (P + 2-line title + meta line, live/review edge), card ⋮ as a 44 px target opening the Move/Run sheet, long press opens it too. | M | 4 |
| 6 | **Task drawer sheet**: header with ⋯, fact chips, the long tail as rows that open in place, sticky action bar with the status's primary action. | M | 1 |
| 7 | **Inbox on phones**: one toolbar row (Needs me · FYI · All + Filters sheet with project, status, types, sort, select); one-line group headers; the project filter as a chip. | M | 1 |
| 8 | **Chat and run page on phones**: compact composer (one line until focused, no hint); Chats sheet from the title; session controls into ⋯; run facts folded into one line; run tabs sticky with the filter icon. | M | 2, 3 |
| 9 | **Runs, Memory, Lanes and Milestones toolbars on phones**: one row + sheet each; compact rows; lane controls into the lane ⋮; milestones as rows. | M | 3 |
| 10 | **Phones in landscape**: the phone frame for touch screens under 500 px tall (rail + bar + strip); Board columns side by side. | S | 3, 4 |
| 11 | **Swipe on task cards** (only if Q3 = yes): right = next status, left = Move… sheet, undo toast like the Inbox. | S | 5 |
| 12 | **Bug VM-1612 (filed, backlog): the project "Running" line overlaps** the node-down text and the runs toggle at ≤ 448 px. Independent of the redesign; task 2 replaces the line on phones. | S | — |

Tasks 1–5 alone bring the board from 3 to 7 cards.

## Components
- **Reused**: tokens and sizes of DESIGN §2 (44–48 px touch controls, radius 12 for phone cards), `Pill`,
  `Segmented`, the phone sheet style of the Board Filters popover (`usePhoneSheetStyle`), the Inbox swipe row and
  undo toast (VM-928), the bottom tab bar, the transcript, `StatusPill`.
- **New (named)**: `PhoneTopBar` (back · title + section ▾ · actions), `SectionSheet`, `StatusStrip` +
  `StatusSheet`, `useScrollChrome` (hide on scroll for top bar, strip and toolbar), `PageToolbar` (one row: view
  select, search with count, filter button with count, primary +), `FilterChipLine`, `StatusPicker` (sticky jump
  chips with counts), `CompactTaskCard`, `MoveSheet`, `ActionBar` (sticky bottom bar of a sheet), `CompactComposer`.

## Responsive notes
- The phone frame is used below 768 px wide (as today) **and** on touch screens under 500 px tall (landscape).
  Desktop and tablet layouts do not change.
- 412×915 and 390×844 behave like 448×998: the rows are one line each and only the content gets shorter. Nothing
  depends on the Pixel's width. At 390 px the top bar keeps ~170 px for the title.
- The URL bar / PWA case (448×920) loses 78 px of content only; the chrome stays the same.

## Open questions (one inbox item each)
1. **Q1 — project sections on a phone:** (a) **Section sheet from the title** (recommended: keeps one global bottom
   nav; one more tap between sections), or (b) a **project bottom nav** (Controller · Board · Runs · Needs you · More)
   inside projects, with the global places under More.
2. **Q2 — Kanban on a phone:** (a) **one grouped list of all statuses** with the sticky status picker
   (recommended: In progress and Review are on the first screen together with To do), or (b) **one status at a time**
   (today's model) but with page scrolling, swiping sideways between statuses.
3. **Q3 — swipe on task cards** for status changes: (a) **no, ⋮ / long press only** (recommended for now: fewer
   accidental moves; can come later), or (b) yes, as drawn in `02-board.html`.

## Files
- `README.md` — this proposal. `01…07-*.html` — artboards (built by `build.py` from `phone.css`).
- `today/` — today's screenshots at 448×998, landscape, contact sheets per viewport, `measurements.json`.
- `tools/` — `seed-phone.mjs` (seed extras), `measure.mjs` + `screens.json` (measure the app), `table.mjs` (tables
  from `measurements.json`), `contact.mjs` (contact sheets), `frames.mjs` (shoot and measure the artboards' frames).
  To repeat: seed as above, start the built master on a free test port with `VIBEM_SCHEDULER=0`, then
  `node docs/design/proposals/VM-1598/tools/measure.mjs http://127.0.0.1:<port> <owner password> <out-dir>`.
