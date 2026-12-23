# UI looks audit, 22 December 2026 · VM-2224

**Status: in progress, first run (`01MAG7W5`, build `f95ae1d5f`). No task is filed yet: 0 of 200.** The run stopped at its context limit after the
first look at most screens. Everything below is a **candidate**: seen on a screenshot or measured, but not yet traced to its component file and not
yet checked with `vibem task similar`. No product code was changed.

## Setup

- Throwaway master on port 3101: `../bug-hunt-2026-12-22-ui/start-master.sh 3101 <dir> bulk`, then `seed-extra.mjs` and `seed-widgets.mjs` of
  `../ui-audit-2026-12-08/` (pipelines, integrations, chat widgets). Its one node has no agent and turns unreachable after a few minutes.
- `shoot.mjs`: screenshots (`--tall` shows the whole page) and measurements of every screen at any width, mode and theme.
- `area.sh '<regex>'`: the same for one group of screens, 15 to 25 s. `pair.mjs`: contact sheets, widths side by side.
- Screenshots go to the git-ignored `.playwright-mcp/looks/`. The sheets are artifacts of VM-2224 (`artifacts.json`: file to id).
- The scan prints `over` lines for sticky bars, line-clamped text and screen-reader text too. Look at the screenshot before believing one.

## Candidates

All seen in expert mode, light. "Sheet" names the file in `artifacts.json`; without a width the candidate shows at 1280 and 390 px. The severity is a first guess.

### Shared components

| Id | P | Where | What is wrong | Proposed look | Sheet |
|---|---|---|---|---|---|
| TH | P2 | Tables of Nodes, Account pool, Logins per node, Active sessions, Secrets, Notifications, Runs, Permissions, project MCP; 1280 | Column headers stand centred over left-aligned cells; in Permissions the capability names and keys are centred too, so wrapped names look ragged | Headers aligned like their cells, one rule for all tables | b5, c2, c5, c7, d3, d4, e2, g3 |
| PH | P2 | Every project page, 1280 | About 290 px of header before the content: name in the top bar and again below, scheduler banner, running, phase and limits lines, `slug · prio 0 · 0 repos`; the tab divider ends 17 px past the content column | One compact header: name once, one status line, divider as wide as the column | e1, e2 |
| SH | P2 | Settings, 390 | Top bar, section select, search, "Settings / X" and often a card titled X: about 230 px and the title up to four times | Section select as the only title | c5, c7, d1 |
| PN | P3 | Settings and project Settings | Sections are a select on one and a pill row on the other; "3 overrides" and "1" mean the same; only one has a heading | One pattern for both | c6, g1 |
| PV | P3 | Settings, project Settings, Integrations | One idea in many words: platform default, global default, DEFAULT, GLOBAL, inherited, from built-in, this project, overridden here; "this project" is orange although DESIGN says blue | One word and one colour per layer | g1, c6 |
| LK | P3 | Rules, Models and effort, dashboard cards | Text links are orange in some places, blue in most; "all" is grey beside a blue "123 open" | One link colour | d2, c6, b1 |
| IC | P3 | Integrations, cards | The tag repeats the tab ("deploy" on Deploy), "Used by —", Enabled is a checkbox beside a switch in the same card; one card fills half the row | Drop the tag, hide empty facts, one kind of switch | c3, c4, c5 |
| IA2 | P3 | Integrations, all tabs | The add button is called Add, Add integration, Provider, Account or Add server, primary on some tabs and not on others; Git, AI and MCP have two | One name and place, one primary | c1 to c5 |
| TB | P2 | Integrations, 390 | On Secrets and MCP the open tab is outside the visible part of the tab row. Check first whether it only had not scrolled yet; else a return of VM-1258 | Open tab scrolled into view | c4, c5 |
| OR | P3 | MCP, project MCP, Pipelines, Board | Orange for things that need nobody: "built-in" on seven rows, "global", "0 of 8 parallel lanes". DESIGN asks for it (McpRow, LaneLimit) against its own palette rule | Grey unless something needs the owner | c4, g3, b9, e1 |

### Pages

| Id | P | Where | What is wrong | Proposed look | Sheet |
|---|---|---|---|---|---|
| TK | P2 | Task drawer at 1280, task page at every width | Up to seven buttons in three rows with the main one in the last; then 14 to 17 fields, many "none" or "no", before description and acceptance. The phone drawer already has the better order | Main action first, description and acceptance next, fields folded and empty ones left out | f3, h3 |
| MO | P2 | Settings, General, Models and effort | 14 boxes with the same model description, effort under it: about 780 px at 1280 and about 2,500 px at 390, boxes nested in boxes | One line per kind of run: model and effort side by side, description in the picker | c6, d7 |
| R1 | P2 | Project, Runs, 1280 | Three closed statistics cards push the run list to about 500 of 860 px | List first, statistics below or on one line | e2, h3 |
| PG | P2 | Project settings, General | Facts, Memory from data, Save as template and Export (long text, 12 ticks) come before the first setting | Settings first, template and export last | g1 |
| SS | P2 | Settings, Secrets, 1280 | Names are cut ("INTEGRATION_PORTAINER_…") while the Value column shows only dots; "by name only" on nearly every row; the system pill wraps | Drop Value, give the room to the name | d4 |
| RP | P2 | Run page | Title is "run ggnt7cgc"; the task title is cut to about 20 characters in a side card; the transcript starts at half height | Task title as the title, id as a detail | f1, f2 |
| AC | P2 | Activity, dashboard Recent activity, 1280 | Three lines for each event in a 1,240 px card, with the raw type cut ("preferences.chan…"). DESIGN describes one row | One row with a readable type | b1, b5 |
| IN | P2 | Inbox | Three nested levels for one yes/no question; age and count twice; on the phone the project name leaves no room for the task; "RECOMMENDED" in the list is "default" in the open card; the open card has two text fields and three help lines; tab order differs between phone and desktop | One level for a single item, one word, one text field | a2, b2 |
| IF | P3 | Inbox filters, 1280 | 14 type chips in two rows, several at 0; the state is shown by a select and again by a chip | Hide empty types, show the state once | a2, b3 |
| NM | P3 | Needs me | "Recommended Yes · answered one by one" repeats the marked button; large uneven gaps at 390 | Drop the line, even spacing | a1 |
| NO | P3 | Node page | Unreachable is said six times; the Tools card only points to the Tools tab; a red "Remove node…" stands between Diagnose and Cordon | Say it once in the banner; drop the card; Remove in the menu | b6 |
| DN | P3 | Dashboard, node offline | The same red sentence under every live run, three more notes in the Nodes card | A short pill per run | b1 |
| AI | P2 | Integrations, AI | Five-line account cell, "ok" beside "health ok", actions as plain text; at 768 names and buttons are printed over each other (notes on VM-2224) | One state, actions in a menu | c2 |
| US | P3 | Usage | Breakdown headers do not stand over their numbers; red "new" on every row; memory label cut; the Nodes card is half empty with one node | Align, show "new" once | b7 |
| ME | P2 | Memory, 1280 | Five rows of controls above the list; "+ New" drops alone to the last row, behind Export now | Search and New on one row, filters in one menu | e4, h4 |
| LA | P3 | Board, Lanes | Raw key `workflow.max_dev_runs` in a sentence, "+ Lane (limit reached)" on its own row, cards drawn differently from Kanban | Short sentence, same card | e2 |
| BC | P3 | Board cards | The source "owner" on every card, in two different places; unexplained dots in the Lanes chip | Show the source only when it is not the owner | e1, h2 |
| CA | P3 | Settings, Advanced | Context warning and critical for six modes are 12 long rows, one labelled "global_controller" | One table, modes by limits | d7 |
| SK | P3 | Settings, Skills | "New skill" stands in the middle of the row; raw file and preview show the same text; at 390 the details are below the whole list | Button at the edge, preview first | d1 |
| ST | P3 | Settings, Tools; project Tools | Each update repeats the same policy text; "on demand" twice a row; the project page explains one rule four times | Say it once above the list | c7, g3 |
| SE | P2 | Search | Task hits show raw data `["checkout","vat","b2b"]`; at 390 a long title takes nine lines | Labels as tags, titles cut at two lines | b10 |
| PL | P2 | Pipelines | At 1280 a long name is cut without an ellipsis; at 390 Run is a bare icon about 29 px wide | Ellipsis, 44 px button | b9 |
| WS | P3 | Workshop, Chat | Up to five orange buttons at once (New chat, Run now on every runbook, Send) | One primary | h1 |
| NT | P3 | New task, expert | More than ten fields open at once; Milestone alone on a row; "feature → dev run" says little | Rare fields under More fields | f1 |
| CC | P3 | Controller chat, 390 | Chat name in the select and again below; in a project the filter covers the context value | Name once, value whole | b8, e3 |
| WT | P3 | Workbench, Terminal | A 70-word paragraph beside the form | Two lines, the rest as help | e5 |
| AU | P3 | Settings, Automations; project Automation | The "last" cell of a schedule takes four lines at 1280; the empty Schedules section has its button in the card, the others in the header | Wider column, buttons in one place | d1, e4 |
| GL | P3 | Glossary, About | Glossary terms are in no order; About gives the version four times | Sort; version once | b11, d6 |
| T7 | P2 | 768 px, expert | Measured: Settings, Tools and project Tools have their switches and Add buttons 54 px outside the card and descriptions 0 px wide; Jobs prints names over scopes; the MCP list prints text over its pills | A narrow layout before the columns collapse | none yet |

## Owner's choice (not to be filed)

- The DEFAULT badge on nearly every settings row in expert mode. Recommendation: show a badge only where a value differs. DESIGN section 4 asks for it today.

## Coverage

- **Looked at, 1280 and 390, expert, light:** all global pages, every Integrations tab, every Settings section but Tools (Projects, Nix), and most
  project tabs, runs, a task drawer and task page, the workshop and the project with much data. Long pages only to their first 900 to 2,100 px.
- **Measured only:** all 173 screens at 768 and 1920, expert, light. Their output was read only in part, and the lines for contrast,
  small targets and boxes that scroll sideways at no width: run `shoot.mjs --noshot` again and read them.
- **Shot, not looked at:** dark, expert, 1280 and 390.
- **Not started:** simple mode, the fresh install and setup wizard, login, pipeline detail pages of a project (they live under
  `/projects/<slug>/automation/pipelines/`), dialogs, menus, popovers and toasts, loading and error states, a live node.
