# Simple-mode density (VM-2180): work in progress

This is a partial walk. The run ended at its context limit, and the next run continues from here.

## Done so far

- **Tooling.** `walk.mjs` drives a seeded throwaway master
  (`../bug-hunt-2026-12-15-ui/start-master.sh 3102 <dir> seed`, owner password `hunt-owner-password`).
  - Pages are listed in `pages.json`. Run it with `node walk.mjs simple` or `node walk.mjs expert`.
  - It sets the mode through `PATCH /preferences {ui_mode}` and the `vm-ui-mode` localStorage key.
  - Inner scroll areas are unrolled, so the screenshots are full pages. Dialogs and drawers are not unrolled: their
    text is complete in `text/`.
- **Before material in simple mode, at 1280 and 390 px, for 18 pages:**
  - Screenshots in `shots/<page>-simple-<width>.png`.
  - Visible text in `text/`.
  - Counts in `metrics-simple.json`: buttons, links, inputs, columns, badges, monospace text, ids, token figures,
    words.
- **Expert mode:** not shot yet. The walk was stopped; run `node walk.mjs expert`.

## First observations (to verify and complete per element)

- **Simple mode only hides navigation** (VM-1779: `Shell.tsx:374`, `ProjectPage.tsx:160`, board views, `TaskForm`,
  `SettingsGroups`). The pages themselves are the same as in expert mode.
- **Project header (every project tab).**
  - Shows `shop · prio 0 · 0 repos`.
  - Shows "Dev phase · 38 min of 4 h: more dev work".
  - Shows a "Limits" line with account names.
  - The sidebar marks each project with its run mode (`dev` / `test`).
- **Runs list:**
  - 9 columns (run id, status, node · account, model + effort, started, tasks, duration, tokens in/out, cost).
  - Three analytics panels: work cycle, models, flaky tests.
  - It shows no task title, so a run does not say what it worked on.
- **Run view:**
  - A `lane A` badge, although lanes are hidden in simple mode.
  - Node, account, model · effort and tokens in/out/cache.
  - A stats line `0 msg · 0 tools · 0 in · 0 out · 0 cache`.
  - Tabs Live/Log/Artifacts/Details, a Terminal button and a Branches card.
- **Task drawer:**
  - 14 fields, including Source, Mode, Run profile, Model override and Attempts.
  - 13 sections (assumptions, dependencies, runs, commits, inbox…).
  - 5 status buttons (To review / Mark done / Reopen / Block / Cancel).
- **Inbox:**
  - 14 type chips (Questions … Notices), project and task groups, `by run:<ULID>`, `gate deploy`,
    "confirms itself <date>", `default` badges, and long explanation text under each item.
  - Simple mode needs only To answer / FYI plus the project filter.
- **Usage:** a Nodes section (CPU, memory, disk, runs), limit-window charts, and 4 breakdown tabs with slugs.
- **Settings › General (simple):** "The 19 settings most owners change", yet the page has 1,700 words and 97 buttons.
  The Models and effort grid alone shows every effort level for every mode. Coordinate with VM-1758.
- **Project settings › General (simple):**
  - Slug and key prefix, config "Overridden here" keys (`integrations.roles.repo_host = Built-in`), memory sizing,
    Save as template, and a 16-part Export.
  - 1,800 words and 98 buttons.
- **Dashboard:**
  - "Live runs" cards show run id, node, account, model and tokens.
  - A Nodes card shows CPU and memory.

## Left

- Expert shots.
- Per page, a table element → keep / on demand / expert only, with the reason.
- Annotated or mockup screenshots: hide the "expert only" elements through injected CSS in `walk.mjs`.
- Flows: new project, add a task, answer an inbox item, controller chat.
- The README report.
- Deduplicated tasks per page group, with e2e at 1280/390 in both modes.
