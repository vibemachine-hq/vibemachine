# UI audit, December 2026 (VM-350)

Status: audit complete (run 01M8TA32, 2026-12-02); 30 findings filed, **35 more ready to file** (see below). Earlier runs 01M8T5NM and 01M8T7ST filed the first 20 findings, but
their report and screenshots were lost when those runs stopped. This file rebuilds the report and adds the findings of
this run.

> Path: the task asks for `docs/design/UI-AUDIT-2026-12.md`. Research runs may only write under `docs/research/**`
> and `docs/proposals/**`, so the report lives here. A later dev run can move it next to `CLICK-QA.md` and
> `CONFORMANCE.md` if the owner wants it there.

## Action needed: the run guard stops audit runs at 10 tasks

Every run on this task has been stopped by the run guard `tasks_created` (limit 10): VM-352..361 (run 01M8T5NM),
VM-365..374 (run 01M8T7ST) and VM-376..385 (this run) are exactly ten tasks each. The 11th `vibem task add` fails with
`guard_exceeded: run guard tasks_created exceeded (limit 10)`, and the run's API token is revoked at the same moment.
After that no handoff, artifact, memory entry or summary can be written, and the earlier runs lost their reports this
way. This run committed everything to git instead:

- the 35 unfiled findings, each ready to file as one backlog task (title, priority, milestone, labels, description
  with screen/URL, viewport/theme, what is wrong, expected with the DESIGN.md citation, cause, e2e acceptance), are in
  [`UI-AUDIT-2026-12-pending.md`](UI-AUDIT-2026-12-pending.md);
- one screenshot per block is in [`ui-audit-2026-12/`](ui-audit-2026-12/), named `<block id>-*.png`.

To finish VM-350, the owner or the controller should either file them (`vibem task bulk` from the blocks, then
`vibem artifact add` the PNGs and delete them from git), or raise the guard for research runs that are asked to file
many tasks. The guard and the token revocation should also be visible to the run before it hits them, e.g. in
`vibem next` or the prompt ("this run may create at most 10 tasks").

## Method

- Tree at `6b537cb1` (main + VM-290), `pnpm build`, seeded with `scripts/seed-ui.mjs` into a throwaway data dir, master
  on test port 3113 (role `master`, scheduler off), the same setup as `e2e/global-setup.ts`.
- A Playwright pass (Chromium headless shell 1255, the run container's) over every nav screen, project tab, settings
  section and run page of the seed (the 61 screens of `e2e/screens.spec.ts` plus board List view, the remaining
  settings sections, project settings sections, Workbench sub-tabs, Runbooks, other projects' tabs and all 15 seeded
  runs) at 1280 × 800 and 390 × 844 (touch), light and dark, locale en-GB. For each page it saves a full-page
  screenshot and records: console errors and page errors, HTTP responses ≥ 400, horizontal page overflow, text cut
  by `overflow: hidden` without an ellipsis, ellipsised text, overlapping controls and text past the viewport edge.
- A second throwaway master with an empty data dir (no node, no account, no runs, one blank project) on port 3112,
  with the same pass over 33 screens, covered the empty states.
- Seven reviewer agents, one per screen group, compared every screenshot (light/dark × 1280/390) with DESIGN.md and
  CONFORMANCE.md. They also drove the interactive states on the live seeded master, with every non-GET request
  blocked: drawers, dialogs (opened, then Cancel/Esc), menus, the palette, filters, hover readouts, a Settings edit
  that was then discarded, and not-found URLs. They also took 1440 × 900 and 1920 × 1080 shots of the wide pages.
  Each finding was then checked against the source (`file:line` in the task) and against the open tasks.
- Screenshots: `/var/tmp/VibeMachine-shots/audit*/` (not in git); the ones that show a finding are attached to its
  task (`vibem artifact ls --task <KEY>`), or for unfiled findings committed under `ui-audit-2026-12/`.
- Expected behaviour is cited from `docs/DESIGN.md` (which wins over the mockups) and `docs/design/CONFORMANCE.md`. The
  exported mockups in `docs/design/mockups/project/*.dc.html` are uncompiled templates: opened in a browser they show
  `{{r.name}}` placeholders, so they served only as markup reference.

## Findings

| # | Screen | Finding | Kind | Task |
|---|---|---|---|---|
| 1 | Activity / Inbox / Dashboard | 'Node is offline' health item resolved by a stale self-test while the node is still down | bug P1 | VM-352 |
| 2 | Project tabs (all) | last tab hard-cut at 1280 px, active tab scrolled out of view | bug P2 | VM-353 |
| 3 | Board · Kanban | task key wraps, source tag cut when the card has a lane badge | bug P2 | VM-354 |
| 4 | Settings · General / Project General | quiet-hours inputs too narrow ('11:00 PI') | bug P2 | VM-355 |
| 5 | Settings · Tools | filter chips run under 'Check for updates' | bug P2 | VM-356 |
| 6 | Controller / Chats (phone) | red 'node offline' pill clipped | bug P2 | VM-357 |
| 7 | Nodes | '4/1 run slots' counts the controller session | bug P2 | VM-358 |
| 8 | Search | Markdown bold highlighted like a match | bug P2 | VM-359 |
| 9 | Settings · Notifications | 8 settings shown twice with different labels | bug P2 | VM-360 |
| 10 | Settings · All keys | two account-order editors that disagree | bug P2 | VM-361 |
| 11 | Accounts / Dashboard / Automations / Add node | 12 h AM/PM times while the rest is 24 h | bug P2 | VM-365 |
| 12 | Usage | Tokens tile sub line does not add up to the total | bug P2 | VM-366 |
| 13 | Phone, many screens | touch targets under 44 px | bug P2 | VM-367 |
| 14 | Transcript | owner chat messages styled as steer events | bug P2 | VM-368 |
| 15 | Run Log / runs list / Diagnostics | raw Markdown backticks in fix hints | bug P2 | VM-369 |
| 16 | Skills preview | nested lists and soft breaks rendered wrong | bug P3 | VM-370 |
| 17 | Run page | empty Log/Transcript/Artifacts texts ignore the run status | bug P2 | VM-371 |
| 18 | Run page | read-only banner names a missing Take over button, grey not blue | bug P2 | VM-372 |
| 19 | Run · Live | disconnected node shows 'CPU 0%' | bug P3 | VM-373 |
| 20 | Run page | `?tab=live` of an ended run highlights no tab | bug P3 | VM-374 |
| 21 | Inbox detail (phone) | "Tap an option to answer right away" on items without options | bug P2 | VM-376 |
| 22 | Dashboard | `limited` account pill yellow (red elsewhere, DESIGN §2) | bug P2 | VM-377 |
| 23 | Memory / Search | run summary title "refreshed (refreshed (by owner))" | bug P3 | VM-378 |
| 24 | Search | phone titles truncated, orange inbox pill, raw Markdown snippets | cosmetics P3 | VM-379 |
| 25 | History & undo | mid-word breaks, literal `\n`, uppercased titles, prose in mono | cosmetics P3 | VM-380 |
| 26 | Activity | config rows without History/undo link | bug P3 | VM-381 |
| 27 | Command palette | orange action icons, dialog actions hinted `page` | cosmetics P3 | VM-382 |
| 28 | Dashboard | meter label wraps, `16 %` vs `43%`, phone run meta wraps | cosmetics P3 | VM-383 |
| 29 | Projects | short name truncated by its pills, cramped columns | cosmetics P3 | VM-384 |
| 30 | Transcript | usage line without separators | cosmetics P3 | VM-385 |

Not filed yet (35, ready to file; ids refer to blocks in `UI-AUDIT-2026-12-pending.md`):

| Block | Finding | Kind | Task |
|---|---|---|---|
| G1 | Workbench with no node: enabled 'Open terminal'/'Open browser', Files says 'again' and 'pick a file in the tree' with no tree | bug P2 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#G1` |
| G2 | Add account: recommended Claude login has an enabled Start with no ready node (Codex path is guarded) | bug P2 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#G2` |
| G3 | Chats: unknown chat id renders a live chat with a working composer | bug P2 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#G3` |
| G4 | Dashboard on a fresh instance: empty Nodes/Accounts cards offer no action; Live runs text contradicts 'Scheduler is off' | bug P2 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#G4` |
| G5 | Not-found states inconsistent (node, task, run, settings section) | bug P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#G5` |
| G6 | Global controller logs a 404 console error before its first session | bug P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#G6` |
| G7 | First self-test of a fresh install labelled '(upgrade)'; '1 warnings'; outbox lag '— 0 events behind' | bug P3 · M8 | not filed — `UI-AUDIT-2026-12-pending.md#G7` |
| G11 | Project header on an empty project blames the scheduler and offers Run now | bug P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#G11` |
| G-empty-polish | Empty-state polish: Chats box flush on card edge, Containers repeats its title, Search 'Files' chip without count | bug P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#G-empty-polish` |
| B1 | Composer hint says "Enter sends" on phones, where Enter inserts a new line | bug P2 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#B1` |
| B2 | Kanban card of a task with a running run shows no run | bug P2 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#B2` |
| D1 | Project Settings › MCP (phone): the 'chat' column of the MCP × mode matrix is off-screen | bug P2 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#D1` |
| D2 | Automations execution log: failure reason truncated with no tooltip | bug P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#D2` |
| Header | Project header cosmetics (every project tab) | cosmetics P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#Header` |
| Automations | Automations tab cosmetics | cosmetics P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#Automations` |
| ProjectSettings | Project Settings cosmetics | cosmetics P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#ProjectSettings` |
| Memory | Memory cosmetics | cosmetics P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#Memory` |
| Board | Board toolbar, List and drawer cosmetics | cosmetics P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#Board` |
| ChatsDialog | New chat dialog mixes two field styles | cosmetics P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#ChatsDialog` |
| Runbooks | Runbook cards | cosmetics P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#Runbooks` |
| ControllerCosmetics | Controller transcript cosmetics | cosmetics P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#ControllerCosmetics` |
| C1 | A `lost` run looks like a neutral end, not a failure | bug P2 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#C1` |
| C2 | Runs list "Why it failed" hides the reason when the run has no system log | bug P2 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#C2` |
| C3 | Opening a live run scrolls its header and Stop/Take over out of view | bug P2 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#C3` |
| RunPage | Run page and runs list cosmetics | cosmetics P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#RunPage` |
| F1 | All keys: nullable switch shows "off" while the effective value is on | bug P2 · M6 | not filed — `UI-AUDIT-2026-12-pending.md#F1` |
| F2 | Diagnostics shows a stale self-test that contradicts open health items | bug P2 · M8 | not filed — `UI-AUDIT-2026-12-pending.md#F2` |
| F3 | Small Settings bugs | bug P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#F3` |
| SettingsCosmetics | Global Settings sections cosmetics | cosmetics P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#SettingsCosmetics` |
| E1 | Node page Settings: "Cordon / Drain above" points at buttons that do not exist; task key in help text | bug P2 · M7 | not filed — `UI-AUDIT-2026-12-pending.md#E1` |
| E2 | Usage: two KPI tiles count "ended runs" differently | bug P3 · M8 | not filed — `UI-AUDIT-2026-12-pending.md#E2` |
| E3 | Settings save bar on phones floats ~80 px above the tab bar and hides the edited field | bug P3 · M5 | not filed — `UI-AUDIT-2026-12-pending.md#E3` |
| Nodes | Nodes page and Add node dialog cosmetics | cosmetics P3 · M7 | not filed — `UI-AUDIT-2026-12-pending.md#Nodes` |
| Jobs | Jobs screen cosmetics | cosmetics P3 · M8 | not filed — `UI-AUDIT-2026-12-pending.md#Jobs` |
| UsageAccounts | Usage and Accounts cosmetics | cosmetics P3 · M8 | not filed — `UI-AUDIT-2026-12-pending.md#UsageAccounts` |

Automated checks over all 264 seeded and 132 empty page loads found **no console errors** except two expected 404s
(unknown project; the global controller before its first session, which is G6). They also found **no horizontal page
scroll at 390 px** and no text hard-cut outside screen-reader-only spans. The findings above come from the visual
review and the interactive passes.

Known issues seen again (no new task): VM-249, VM-330, VM-352, VM-353, VM-354, VM-355, VM-356, VM-357, VM-358, VM-359,
VM-360, VM-365, VM-366, VM-367, VM-368, VM-369, VM-370, VM-371, VM-372, VM-373, VM-374, VM-334, VM-262, VM-210.

## Coverage

| Area | Screens | 1280 / 390 · light / dark | 1440 / 1920 | Interactive | Empty / error |
|---|---|---|---|---|---|
| Dashboard | `/` | yes | yes | — | yes |
| Inbox | `/inbox`, archive, item detail of every kind | yes | — | yes | yes |
| Activity | `/activity`, type chips | yes | — | yes | yes |
| Projects | `/projects`, New menu/dialog | yes | — | yes | yes |
| Project · Controller | shop, sync-music, long name; slash menu | yes | — | yes | yes |
| Project · Board | Kanban, Lanes, List (3 projects); drawer, ⋮ menu, Board settings, Run now ▾, phone switcher | yes | 1920 | yes | yes |
| Project · Milestones | shop, sync-music (seed has no milestones) | yes | — | link only | yes |
| Project · Runs + run page | 4 lists, 15 runs (all modes/statuses), tabs Transcript/Log/Artifacts/Details/Live, Stop dialog | yes | — | yes | yes |
| Project · Chats | list, New chat dialog, unknown id | yes | — | yes | yes |
| Project · Workbench | Files, Browser, Terminal | yes | — | partly | yes |
| Project · Containers, Memory, Repos | incl. Add repo dialog, memory item | yes | — | yes | yes |
| Project · Automations (+ Schedules, Environments) | rule/schedule/environment dialogs | yes | — | yes | yes |
| Project · Runbooks | shop, workshop | yes | — | — | yes |
| Project · Settings | General, MCP, Skills, Prompts, Packages, Registry, Secrets, Danger zone; 3 projects | yes | — | yes | yes |
| Global controller | `/controller` | yes | — | — | yes |
| Nodes, node page | list, Add node dialog, node Settings sub-tabs | yes | yes | yes | yes |
| Accounts | pool, Add account dialog, Logins per node | yes | yes | yes | yes |
| Jobs | list, drawer (running, failed) | yes | yes | yes | yes |
| Usage | 5 variants, chart hover | yes | yes | yes | yes |
| Search | 6 queries | yes | — | — | yes |
| History | config, project, task | yes | — | yes | yes |
| Settings (global) | all 17 sections + All keys, save bar | yes | yes | yes | partly |
| More, Not found | `/more`, unknown route/project/node/task/run/section | yes | — | — | yes |

## Not covered

- **Workbench Files tree and file viewer.** No seeded project has a repo, so only the empty "No repositories" state
  was seen.
- **Live states that need a node.** The seeded node turns `unreachable` about a minute after the start (no node agent),
  so running runs became `lost` mid-audit. The Live tab, Take over, the Terminal and the Browser streams could only be
  checked with a route-mocked copy of a running run, or not at all.
- **Milestone cards and custom/override skills.** The seed has none.
- **Login, the first-run setup wizard and the PWA/notification permission flows.** These were not part of this pass.
- **Very long lists** (hundreds of tasks, runs or inbox items) and very long free-text values in every field. Only the
  seed's long Cyrillic names were covered.

A follow-up research task for these gaps should be filed together with the pending findings (it could not be filed
from this run).
