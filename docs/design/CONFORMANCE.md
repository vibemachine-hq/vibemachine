# Design conformance (task 372)

Audit of the implementation against the 56 exported artboards in `mockups/project/` and `DESIGN.md` (which wins where
they differ), 2026-11-27, commit after task 371. Screens were compared at 1280 and 390 px in the light and dark theme
from the e2e screenshots (`pnpm e2e`, and `VIBEM_E2E_SCHEME=dark VIBEM_E2E_SHOTS=/var/tmp/VibeMachine-shots/e2e-dark
pnpm e2e`): `/var/tmp/VibeMachine-shots/e2e{,-dark}/{desktop,phone}/<screen>.png` (not in git). Screens without a
screenshot (login, setup) were judged from the source.

Status: **ok** — matches (sample data aside); **deviates** — exists, differs (task named); **missing** — not built
though in M4 scope (task named); **later (Mx)** — belongs to a later milestone, the UI shows a placeholder naming it.

Global findings: design tokens in `styles.css` match DESIGN §2; one orange accent, no purple anywhere (light and dark);
the 9 nav items and the 12 project tabs (incl. Workbench, Containers, Automations, Runbooks — VM-429) match. Fonts: Inter / JetBrains
Mono are not bundled (OFL-1.1 licence question → task 388).

## Fixed in task 372

- Settings sub-nav reordered towards the mockup (General, Security, …, API tokens, Other, About); the structural rest is
  task 376.
- Danger zone: card titled "Danger zone", the config key in mono under each switch, red tint, "N switch(es) on".
- Steer box: accent border and the "delivered at the agent's next turn" hint.
- Logo: the orange signal square of the mockups.
- Accent discipline: Dashboard "n open" and Activity "task →" links blue; "+ Milestone" and Memory "New" secondary;
  `limited` accounts red.
- Inbox: duplicate page H1 removed (the top bar carries the title).
- Copy: MCP "Import JSON"; Containers empty state says what is missing; login subtitle no longer mentions trusted
  networks; Secrets / API tokens empty states explain; placeholders of Global controller and Automations name their
  tasks (77, 357); Jobs placeholder no longer claims "No jobs yet" (task 375); Git provider card shows "owner-only".
- Workbench sub-tabs in mockup order Browser · Files · Terminal (Files stays the default).
- e2e covers every implemented screen incl. project controller/chats/automations, global controller and every
  Settings section; `VIBEM_E2E_SCHEME=dark` runs the suite dark.

## Artboards

| # | Artboard | Implemented as (route · screenshot) | Status | Notes / task |
|---|---|---|---|---|
| 1 | Main — Dashboard | `/` · dashboard | deviates | No pinned projects in the sidebar (378); links fixed |
| 2 | Inbox — desktop | `/inbox` · inbox, inbox-detail | ok | Dismiss instead of Snooze (no API); duplicate H1 fixed |
| 3 | Inbox — phone | `/inbox` · phone/inbox | deviates | 4 rows of chips before the first card (384) |
| 4 | Dashboard — phone | `/` · phone/dashboard | deviates | KPIs before the owner-action card (384) |
| 5 | Project · Controller | `/projects/:slug/controller` · project-controller | later (M5) | Task 76; header meta missing (383) |
| 6 | Board + task drawer | `…/board` · project-board, board-drawer | deviates | No tab counts (383); `blocked` is a column, DESIGN treats it as a flag (383) |
| 7 | Run (live, read-only) | `…/runs/:id` · run-transcript, run-details | deviates | Time bar, PromptRow, ReadOnlyBanner, right column (382); takeover M5 (81) |
| 8 | Nodes + node detail | `/nodes`, `/nodes/:id` · nodes, node-detail | deviates | Header, Role column, green `ready` (383); add node M7 (90), devices M7 (92), cordon M7 (96) |
| 9 | Accounts & limits | `/accounts` · accounts | deviates | Header, Today column, 14-day bars, matrix (380); `limited` red fixed |
| 10 | Project · Settings | `…/settings` · project-settings | ok | |
| 11 | Tokens & components | `styles.css` | ok | Pill shape 18 px/4 px vs 20 px/full (387) |
| 12 | Projects + New project | `/projects` · projects, new-project-dialog | ok | Template/next-mode columns, import are M8 (162, 163) |
| 13 | Milestones | `…/milestones` · project-milestones | ok | "+ Milestone" secondary fixed |
| 14 | Chats | `…/chats` · project-chats | later (M5) | Task 80 |
| 15 | Projects — phone | `/projects` · phone/projects | ok | |
| 16 | Memory | `…/memory` · project-memory | ok | Kind chip counts, History button (383); "New" secondary fixed |
| 17 | Repos | `…/repos` · project-repos | deviates | Git-provider line (383); PR mode M8 (161) |
| 18 | PR review | — | later (M8) | Task 161 |
| 19 | Run · Artifacts | — | missing | Task 377 |
| 20 | Workbench · Browser | `…/workbench/browser` · placeholder | later (M5) | Task 166; tab order fixed |
| 21 | Workbench · Files | `…/workbench/files` · project-workbench | ok | "Open in chat" with chats (M5, 80) |
| 22 | Workbench · Terminal | `…/workbench/terminal` · placeholder | later (M5) | Task 169 |
| 23 | Terminal — phone | — | later (M5) | Task 169 |
| 24 | Activity | `/activity` · activity | deviates | Actor/time filters, more chips (385) |
| 25 | Search + Ctrl K | `/search` · search-*, command-palette | deviates | Palette actions, date filter, Files tab (385); transcripts M8 (105) |
| 26 | Global controller | `/controller` · global-controller | later (M5) | Task 77; placeholder names it |
| 27 | Login | `AuthGate.tsx` | deviates | Remaining attempts, client IP footer (387); copy fixed |
| 28 | Login — phone | `AuthGate.tsx` | ok | |
| 29 | Settings · General | `/settings` · settings-general | ok | Typed cards + 14-section sub-nav (376); All keys and read-only trusted networks recorded in DESIGN.md |
| 30 | Settings · MCP | `?section=mcp` · settings-mcp | ok | "Import JSON" fixed |
| 31 | Prompt builder | `?section=prompts` · settings-prompts | ok | Save in the save bar, not the header (minor) |
| 32 | Settings · Skills | `?section=skills` · settings-skills | later (M5) | Tasks 145/148; placeholder in the sub-nav (376) |
| 33 | Jobs + logs drawer | `/jobs` · jobs | missing | Task 375 |
| 34 | Jobs — phone | `/jobs` · phone/jobs | missing | Task 375 |
| 35 | Automations | `…/automations` · project-automations | later (M5) | Task 357 (environments of task 160 removed by VM-991); placeholder names 357 |
| 36 | History & undo | — | missing | Task 381 |
| 37 | Node detail · Resources | `/nodes/:id` · node-detail | later (M7) | Task 135 (editable resources, GPUs); Docker section card (383) |
| 38 | Containers + prune | `…/containers` · project-containers-empty | ok | Empty title fixed |
| 39 | Run · Live | Live tab · run-live | deviates | Kill / Stop gracefully, request tick, 2×2 grid, browser card (382); steer hint fixed |
| 40 | Run Live — phone | phone/run-live | deviates | Compact control card, last steer event (382) |
| 41 | Setup wizard | `AuthGate.tsx` SetupPage | missing | Task 379 |
| 42 | Setup — phone | `AuthGate.tsx` SetupPage | deviates | Task 379 |
| 43 | Settings · Security | `?section=account` · settings-security | deviates | Red switches, inline revert select, sessions header row (386); title/key/tint fixed |
| 44 | Settings · About | `?section=about` · settings-about | deviates | Node columns, data dir, licence links/counts (386); update state M8 (141) |
| 45 | Settings · Secrets | `?section=secrets` · settings-secrets | deviates | Table + drawer, vault strip (386) |
| 46 | API tokens + Updates & backups | `?section=tokens` · settings-tokens | deviates / later (M8) | Table + dialog (386); updates/backups M8 (101, 141) |
| 47 | Settings · Git | `?section=git` · settings-git | deviates / later (M5) | Providers table M5 (366); owner-only pill fixed |
| 48 | Settings · Tools | `?section=tools` · settings-tools | ok | Catalog, filters, preinstall, nodes × versions, policy (376) |
| 49 | Settings · Packages | `?section=packages` · settings-packages | deviates | Header actions, store meter (386) |
| 50 | New → Workshop | `/projects` · new-project-dialog | missing | Task 331 (M4, its backend 328 is M5 — see PROGRESS assumptions) |
| 51 | Workshop project page | `/projects/<workshop>` · workshop-chat-tab-{light,dark} | deviates | VM-712: six DESIGN tabs + More (product tabs), chat list atop the right column, repo fetch line = newest chat start (DECISIONS 2026-12-05); wake tool row not built |
| 52 | Board with lanes | `…/board` | later (M5) | Task 114 |
| 53 | Add node dialog | Nodes empty state (CLI text) | later (M7) | Task 90 |
| 54 | Account login + matrix | `/accounts` · accounts | missing | Task 380 |
| 55 | Settings · Notifications | `?section=notifications` · settings-notifications | later (M6) | Tasks 86–88, 289 (key table until then) |
| 56 | Settings · Preview DNS | `?section=preview` · settings-preview-dns | ok | Modes, Check DNS, instructions (376) |

Totals: ok 15 · deviates 20 · missing 8 · later 13 (56 artboards; rows 46/47 counted as deviates; updated by task 376). Every deviates/missing row has a task.

## Tasks filed

| Task | Group | Priority |
|---|---|---|
| 375 | Jobs screen | high |
| 376 | Settings structure: General as typed cards, Tools, Preview DNS, placeholders | high |
| 377 | Run · Artifacts tab | high |
| 378 | Sidebar pinned projects | high |
| 379 | First-run setup wizard | high |
| 380 | Account × node matrix + device-code login, Accounts header/usage | high |
| 381 | History & undo screen | medium |
| 382 | Run page layout and Live control completeness | medium |
| 383 | Project header meta + tab counts, Nodes header/Role/green ready, Repos provider line | medium |
| 384 | Phone priorities (inbox chips, dashboard order) | medium |
| 385 | Command palette actions, Activity and Search filters | medium |
| 386 | Settings polish (section header actions, Secrets/Tokens tables, Danger zone switches, Packages, About) | medium |
| 387 | Pill shape, login details | low |
| 388 | [review] Bundle Inter / JetBrains Mono (OFL-1.1) | low |
