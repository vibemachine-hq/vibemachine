# Click-through QA (task 373)

2026-11-27, every screen of the seeded demo instance (`scripts/seed-ui.mjs`, now with jobs) at 1280 px and 390 px.
Method: `e2e/click-qa.qa.ts` (`pnpm exec playwright test -c e2e/qa.config.ts [--project=desktop|phone]`, dark with
`VIBEM_E2E_SCHEME=dark`) loads each screen, then clicks every visible button, link, tab, chip, toggle and select **once
from a freshly loaded page** and records the effect — navigation, a dialog/drawer, an API request or DOM change, or
nothing (a dead control) — with console errors and 5xx answers. Controls that would change the shared seed for later
clicks (sign out, delete, stop, …) are listed, not clicked; their confirmations were checked by hand. Raw results:
`/var/tmp/VibeMachine-shots/click-qa/{desktop,phone}.json` (not in git). Light/dark: the crawl in light; the dark
theme was checked on every screen through the e2e screenshots of task 372 (`e2e-dark/`) — wiring does not depend on it.

## Result

- **1389 controls clicked** (726 at 1280 px, 663 at 390 px): **no console errors, no 5xx, no page errors**.
- **No dead controls.** The 18 "nothing happens" hits are all no-ops by design: clicking the already selected tab/chip
  (`All`, `Transcript`, `Live`, `dev`, account limit policy `wait`) and selects whose only option is the current one in
  the seed (board Label filter, Git test Credential).
- "Not found after reload" rows (36) are crawl artefacts: labels with relative times (`34 min`), and state changed by an
  earlier click of the same crawl (the first crawl clicked "Collapse sidebar" and "Run now"; both are skipped now).
- Skipped (act at once): Sign out; run Stop (confirm dialog with graceful/kill — ok); Archive/Answered/Archived are view
  chips (harmless); config Reset (undoable via the save bar) — all fine.

## Problems found and their fate

| Screen | Element | Result | Fate |
|---|---|---|---|
| Project › Settings › Secrets | whole section | placeholder "coming with task 326" although 326 is done | **fixed** (task 373): lists the project's scoped secrets, sets new ones scoped to it |
| Jobs | whole screen | static "No jobs yet" without asking the API | **fixed** (task 375): real Jobs screen |
| Placeholders (Controller, Chats, Automations, Workbench Browser/Terminal, Global controller) | text | named a task, not the milestone | **fixed**: "coming in M5, task N" |
| Settings › Prompt builder | page text | the e2e placeholder check tripped on the prompt's own words | e2e check adjusted (task 372) |
| Every screen | bottom tab bar (phone) | not in the crawl's selector set | covered by e2e (`more`, navigation in task 73's suite) |

Design deviations (layout, missing sections) are in `CONFORMANCE.md` with tasks 375–388.

## Per screen

Counts: controls clicked · navigations · dialogs/drawers · in-page changes (incl. requests) · dead.

| Screen | 1280 px | 390 px |
|---|---|---|
| dashboard | 10 · nav 5 · dlg 0 · ui 2 · dead 0 | 11 · nav 11 · dlg 0 · ui 0 · dead 0 |
| inbox | 19 · nav 12 · dlg 0 · ui 4 · dead 0 | 20 · nav 12 · dlg 0 · ui 3 · dead 0 |
| activity | 15 · nav 3 · dlg 0 · ui 10 · dead 1 | 13 · nav 4 · dlg 0 · ui 8 · dead 1 |
| projects | 13 · nav 7 · dlg 1 · ui 3 · dead 0 | 10 · nav 7 · dlg 1 · ui 1 · dead 0 |
| global-controller | 3 · nav 0 · dlg 0 · ui 2 · dead 0 | — |
| nodes | 4 · nav 1 · dlg 0 · ui 2 · dead 0 | 1 · nav 1 · dlg 0 · ui 0 · dead 0 |
| node-detail | 6 · nav 3 · dlg 0 · ui 2 · dead 0 | 3 · nav 3 · dlg 0 · ui 0 · dead 0 |
| accounts | 8 · nav 0 · dlg 0 · ui 5 · dead 1 | 5 · nav 0 · dlg 0 · ui 3 · dead 1 |
| jobs | 3 · nav 0 · dlg 0 · ui 2 · dead 0 | 15 · nav 11 · dlg 0 · ui 1 · dead 0 |
| search | 10 · nav 6 · dlg 0 · ui 3 · dead 0 | 7 · nav 1 · dlg 0 · ui 1 · dead 0 |
| project-controller | 17 · nav 10 · dlg 0 · ui 5 · dead 0 | — |
| project-board | 24 · nav 14 · dlg 1 · ui 5 · dead 1 | — |
| project-milestones | 3 · nav 0 · dlg 0 · ui 2 · dead 0 | — |
| project-containers | 17 · nav 10 · dlg 0 · ui 5 · dead 0 | 13 · nav 10 · dlg 0 · ui 3 · dead 0 |
| project-memory | 30 · nav 17 · dlg 2 · ui 6 · dead 0 | 28 · nav 21 · dlg 2 · ui 4 · dead 0 |
| project-repos | 19 · nav 10 · dlg 1 · ui 6 · dead 0 | 15 · nav 10 · dlg 1 · ui 4 · dead 0 |
| project-automations | 16 · nav 10 · dlg 0 · ui 5 · dead 0 | 14 · nav 10 · dlg 0 · ui 3 · dead 0 |
| project-settings | 28 · nav 20 · dlg 0 · ui 6 · dead 0 | 24 · nav 20 · dlg 0 · ui 4 · dead 0 |
| run-transcript | 26 · nav 8 · dlg 0 · ui 8 · dead 2 | 24 · nav 14 · dlg 0 · ui 6 · dead 2 |
| run-live | 31 · nav 14 · dlg 1 · ui 11 · dead 2 | 27 · nav 14 · dlg 1 · ui 9 · dead 2 |
| settings-general | 41 · nav 8 · dlg 0 · ui 13 · dead 0 | 38 · nav 13 · dlg 0 · ui 13 · dead 0 |
| settings-account | 18 · nav 13 · dlg 1 · ui 3 · dead 0 | 15 · nav 13 · dlg 1 · ui 1 · dead 0 |
| settings-models | 45 · nav 13 · dlg 0 · ui 31 · dead 0 | 42 · nav 13 · dlg 0 · ui 29 · dead 0 |
| settings-limits | 62 · nav 13 · dlg 0 · ui 47 · dead 0 | 59 · nav 13 · dlg 0 · ui 45 · dead 0 |
| settings-security | 44 · nav 13 · dlg 0 · ui 30 · dead 0 | 41 · nav 13 · dlg 0 · ui 28 · dead 0 |
| settings-git | 20 · nav 13 · dlg 0 · ui 5 · dead 1 | 17 · nav 13 · dlg 0 · ui 3 · dead 1 |
| settings-packages | 20 · nav 13 · dlg 0 · ui 6 · dead 0 | 17 · nav 13 · dlg 0 · ui 4 · dead 0 |
| settings-mcp | 34 · nav 13 · dlg 0 · ui 20 · dead 0 | 31 · nav 13 · dlg 0 · ui 18 · dead 0 |
| settings-prompts | 27 · nav 13 · dlg 0 · ui 12 · dead 1 | 24 · nav 13 · dlg 0 · ui 10 · dead 1 |
| settings-notifications | 21 · nav 13 · dlg 0 · ui 7 · dead 0 | 18 · nav 13 · dlg 0 · ui 5 · dead 0 |
| settings-secrets | 17 · nav 13 · dlg 0 · ui 3 · dead 0 | 14 · nav 13 · dlg 0 · ui 1 · dead 0 |
| settings-tokens | 19 · nav 13 · dlg 0 · ui 5 · dead 0 | 16 · nav 13 · dlg 0 · ui 3 · dead 0 |
| settings-other | 37 · nav 13 · dlg 0 · ui 23 · dead 0 | 34 · nav 13 · dlg 0 · ui 21 · dead 0 |
| settings-about | 19 · nav 13 · dlg 0 · ui 5 · dead 0 | 16 · nav 13 · dlg 0 · ui 3 · dead 0 |
| project-runs | — | 21 · nav 14 · dlg 0 · ui 3 · dead 1 |
| project-chats | — | 13 · nav 10 · dlg 0 · ui 3 · dead 0 |
| project-workbench | — | 17 · nav 13 · dlg 0 · ui 3 · dead 0 |

## Whole-row click targets (task 534)

Owner feedback: only the name in a list row was clickable. Every list row/card with a primary destination is now
clickable as a whole through one helper, `packages/web/src/ui/rowlink.tsx`: the row keeps one real primary target
(`RowLink` = a router `<a>`, or `RowButton` for open/expand without a URL, both marked `data-row-link`); the row gets
`ROW` (pointer, `hover:bg-s2`, the same background while the target has keyboard focus) and `rowProps()` (`onClick` +
`onAuxClick`). A click on empty space or plain text activates the target; Ctrl/⌘/Shift-click and middle-click open a
link row in a new tab; keyboard focus and Enter use the real link. Nested buttons, links, inputs, toggles, menus and
`[data-row-stop]` keep their own behaviour, and a click that ends a text selection does nothing — so text stays
selectable (why this is not an absolutely positioned overlay link, which would block selection).

| List | Row target |
|---|---|
| Projects (table + phone cards, one markup) | project page `/projects/<slug>` |
| Runs (project tab, desktop table) | run page; phone cards were already one whole `<a>` |
| Dashboard › Nodes | node page `/nodes/<id>` (live runs and inbox rows were already whole links) |
| Inbox cards | open the item's detail (the card's header button); phone quick-answer buttons stay separate |
| Activity rows (page and Dashboard feed) | the row's contextual link (inbox item / run / chat / controller / task); rows without one stay plain |
| Jobs (desktop table) | job drawer `?job=<id>`; phone cards were already whole buttons |
| Nodes (table + phone cards) | node page `/nodes/<id>` |
| Node detail › Runs on this node | run page (when the project is known) |
| Nodes › Provisioning (probes) | the probe's provisioning session, when it has one |
| Milestones cards | milestone details drawer; Tasks link, Details and move buttons keep working |
| Settings › MCP servers | the server's editor drawer; the enable toggle stays separate |
| Automations › Recent executions | the execution's result link (run / job / inbox), when it has one |
| Environments › Deployments | Job log or Approval link, when present |

Already whole-row before this task (unchanged): Chats list, Memory entries, Skills list, Search results (projects,
tasks, memory, files), History versions, Runs phone cards, Jobs phone cards, Dashboard live runs and inbox, More menu.

Deliberately not clickable (no primary destination; only explicit actions): Accounts (no account page; order arrows,
policies), Containers (no detail page; Logs/Terminal/Stop/Remove are actions, the run link is a cross-reference),
Packages, Automations rule cards and Schedules (Edit/Run/Delete/toggle buttons; a whole-card click opening the editor
would be surprising next to Deploy/Run now), Environments cards, project MCP matrix (toggles only), Secrets / vault /
tokens tables (actions only), Repos cards (Edit/Remove), History undo plan. The Board is handled separately.

E2E: `interaction: clicking empty space in a Projects row opens the project (task 534)` in `e2e/screens.spec.ts`.
