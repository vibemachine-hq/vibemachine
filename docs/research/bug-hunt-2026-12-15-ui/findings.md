# Web UI bug hunt, 15 December 2026 · VM-1994 (in progress)

**Status: part 1 of 2.** Run `01M9WB1XA33FHW3FVWFMBF2EN3` audited `e3ba16e0` (develop) and stopped at its context
limit. A container restart then deleted `/tmp`, which held the screenshots, three areas' notes and the scratch
scripts. Nothing is filed yet. This report keeps everything that survived:

- **4 findings confirmed by the lead** (live updates): each was reproduced two or three times and its cause read in
  the code.
- **16 findings reported by two helper passes** (flows, bulk): verify them before filing.
- **3 areas whose notes were lost** (error states, keyboard and screen reader, the full screen sweep): run them again.

The next run re-shoots, checks duplicates, files one bug task per confirmed finding (M33, labels `ui`, `bug-hunt`)
and completes the tables below with task keys and screenshot artifact ids.

## Setup (reusable)

- `pnpm build`, then `start-master.sh <port> <dir> seed|bulk|noseed`. It starts a throwaway master on a test port.
  The scheduler is off and the test-only integration adapter is on. The seeded node is kept for a day. The owner
  password is `hunt-owner-password`. `bulk` adds `seed-bulk.mjs`: a project `bulk` with a mixed-script name, 160
  tasks (Cyrillic, CJK, Arabic, emoji, 300-character and unbroken titles), 180 ended runs, 120 inbox items and 120
  memory entries.
- `live-node.sh <port> <node-home>` joins a **replay node** (`VIBEM_TESTING=1` + `VIBEM_TEST_FAKE_RUNTIME`, a
  recorded Claude transcript, no Docker, no provider). Real runs then start and end in about 50 s while pages are
  open. Start one with `POST /projects/shop/runs {"mode":"dev","node":"hunt-live"}`. The seed's "Test after a dev
  session" automation then starts a test run.
- `observe.mjs <port> <desktop|phone> <light|dark> <tag>` opens Dashboard, Runs, Board, Nodes, Activity, Needs me,
  Usage, a task and the run page while a run starts and ends. It samples the project header for 75 s and compares
  each page's live text with its text after a reload.
- `lib.mjs` holds the Playwright helpers (the run's cached Chromium, login, views 1280 × 860 and 390 × 844 touch,
  themes, console and network watch, a quiet-page wait, layout heuristics). `upload.py` uploads the screenshots that
  findings reference as VM-1994 artifacts. `report.py` prints the tables from `findings/*.json`.

## Confirmed by the lead: live updates (`findings/live.json`)

| Id | Task | P | Screen | Width | Theme | Finding | Screenshot |
|---|---|---|---|---|---|---|---|
| L1 | to file | P3 | Board card, task page Cost, Usage | 1280, 390 | light, dark | After a run ends, the task cost and the Usage totals keep their old values until a reload. Examples: $0.0017 live vs $0.0034 after the reload; Usage "12 runs" vs 13. Cause: `usage` query keys are never invalidated by `run.*` events (`events.tsx:39-53`, `TaskCost.tsx:13-23`). | re-shoot (observe.mjs) |
| L2 | to file | P3 | Project header (Board, Runs, task, run), phone strip | 1280, 390 | light, dark | The header lags run starts and ends by 15–30 s and contradicts itself meanwhile: "Running: 2 dev runs" beside "Test phase: 1 test run active". Stale counts too: "cycle 1 · 1" vs 0, "Runs 2 live" vs 1. Cause: the Running and phase lines come from 15 s / 30 s polls that run events never invalidate (`scheduler.tsx:27-35`, `phase.tsx:12-20`). | re-shoot (observe.mjs) |
| L3 | to file | P3 | Sidebar project rows | 1280 | light, dark | A live controller session's mode is cut to "contr…", and a research run's would be "resea…": the mode column is a fixed 44 px (`SidebarProjects.tsx:451`). | re-shoot (send a controller message) |
| L4 | to file | P3 | Inbox, Needs me, Dashboard | 1280, 390 | light, dark | Every 3 more no-progress runs raise another "Shop: 3 runs without progress" card while the earlier ones stay open: three cards with different cooldown ends, no dedup key. Only the newest card's "Resume now" ends the pause (`stall.ts:96-104`, `:107-171`). | re-shoot (5+ owner-started replay runs) |

## Reported by the helper passes: verify before filing

**Flows** (`findings/flows.json`). These were clicked through on their own masters. They have **not** been checked
against existing tasks.

| Id | P | Finding |
|---|---|---|
| FL1 | P2 (maybe P1) | Dashboard "Tasks done today" counts `task.done` activity events, which the master never writes. It never goes up. |
| FL5 | P2 | Settings: unsaved changes are dropped without a warning when you leave or reload. |
| FL2 | P3 | New project with a taken name: the hint promises "shop", then a second "Shop" is created silently as `shop-2`. |
| FL3 | P3 | The first-run checklist goes backwards when a second project is created. |
| FL4 | P3 | Inbox › Answered and Archive group headers still say "1 need you". |
| FL6 | P3 | History › Undo by actor: the preview names entities by raw ULID, and the page logs a 404. |
| FL7 | P3 | "Needs me" badge and page count 6, but the Inbox "Needs me" tab counts 3. One task together with B2. |
| FL8 | P3 | Recent changes: a permission revert says "(now deny)" without naming the default. Possibly a regression of VM-1833. |
| FL9 | P3 | A drawer left open shows a task deleted elsewhere as live and refetches 404s. |
| FL10 | P3 | Lanes: "Settings → Models" links to a section that does not exist (`?section=models`). |
| FL11 | P3 | Schedules show the raw cron for the forms the dialog suggests (`0 9 * * mon`, `@weekly`). |

**Bulk** (`findings/bulk.json`, on the `bulk` seed)

| Id | P | Finding |
|---|---|---|
| B4 | P2 | Inbox bulk actions on more than 200 selected items always fail ("Invalid request body"; `POST /inbox/bulk` takes ≤ 200 ids). "Accept all recommended" does the same. |
| B1 | P3 | Search and the palette find no CJK word inside a title (unicode61 tokenizer); emoji never match. |
| B2 | P3 | The "Needs you" counts disagree: Dashboard 129, Inbox 123, Needs me 100; recommended 92 vs 72. One task together with FL7. |
| B3 | P3 | Name fields accept 200 characters, the master takes 100, and the UI shows only "Invalid request body." |
| B5 | P3 | While a node is offline, Activity gets an identical "Node … is offline" row every 2 minutes. |

## Lost: run these areas again

- **Error and network states.** The helper pass had 5 findings; their text is lost. Cover failed requests
  (500/403), 401 mid-session, offline and slow requests on the main screens. Do not repeat VM-1986 to VM-1991.
- **Keyboard and screen reader.** 13 findings, text lost. Cover landmarks and headings, focus rings in both themes,
  dialog focus traps, Escape and focus return, arrow-key widgets, labels and live regions, and a keyboard way to move
  a board card. Do not repeat VM-1992.
- **Full screen sweep.** Every route of `STATIC` in `e2e/helpers.ts`, plus the screens it lacks, at 1280/390 in light
  and dark. 4 findings, text lost; its S1 matched FL7/B2.

## Checked and fine (no finding)

The run page follows a run live: starting → running → succeeded, Live tab, composer and cost. Board columns follow
runs. Node metrics update live. Inbox items raised or answered elsewhere update the badges and lists.

When a node dies mid-run, every open page shows it unreachable within about 60 s, and the run page warns "node
offline" (the VM-1233 fix holds). A master restart shows "offline · Reconnecting…", then live again with events
flowing. The controller chat works end to end on the replay node.

Two devices editing one task get a clear 409 message ("Reload it (your changes are dropped)"), with no lost update.
Unsent text survives live updates in the inbox note, task note, chat composer, board search and memory search.
VM-1815 did not come back.

## Unconfirmed suspicions (not filed)

- The Dashboard Live runs card polls `/runs/:id/monitor` for runs on unreachable or non-inspecting nodes. It logs
  409/502 console errors, the same class as VM-1256. Seen only with the replay node.
- After a master restart the pill can stay "Reconnecting…" for up to 30 s (back-off).
- Cancelling a task from the card menu or the drawer has no confirmation and no feedback.
- Long titles are clipped without a tooltip on Usage and the Board list (DOM scan only).
- The Projects Sort select's accessible name is "SortPriorityNameNewest".
- The page behind the New project dialog is not inert.
- A backlog task offers "Reopen", and on the phone its main button is "Mark done".
