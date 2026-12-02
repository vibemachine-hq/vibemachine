# UI audit, December 2026 (VM-350)

Status: in progress (run 01M8TA32, 2026-12-02). Earlier runs 01M8T5NM and 01M8T7ST filed the first 20 findings, but
their report and screenshots were lost when those runs stopped. This file rebuilds the report and adds the findings of
this run.

> Path: the task asks for `docs/design/UI-AUDIT-2026-12.md`. Research runs may only write under `docs/research/**`
> and `docs/proposals/**`, so the report lives here. A later dev run can move it next to `CLICK-QA.md` and
> `CONFORMANCE.md` if the owner wants it there.

## Method

- Tree at `6b537cb1` (main + VM-290), `pnpm build`, seeded with `scripts/seed-ui.mjs` into a throwaway data dir, master
  on test port 3113 (role `master`, scheduler off), the same setup as `e2e/global-setup.ts`.
- A Playwright pass (Chromium headless shell 1255, the run container's) over every nav screen, project tab, settings
  section and run page of the seed (the 61 screens of `e2e/screens.spec.ts` plus board List view, the remaining
  settings sections, project settings sections, Workbench sub-tabs, Runbooks, other projects' tabs and all 15 seeded
  runs) at 1280 × 800 and 390 × 844 (touch), light and dark, locale en-GB. For each page it saves a full-page
  screenshot and records: console errors and page errors, HTTP responses ≥ 400, horizontal page overflow, text cut
  by `overflow: hidden` without an ellipsis, ellipsised text, overlapping controls and text past the viewport edge.
- Screenshots: `/var/tmp/VibeMachine-shots/audit/<theme>-<d|p>/<screen>.png` (not in git); the ones that show a
  finding are attached to its task (`vibem artifact ls --task <KEY>`).
- Expected behaviour is cited from `docs/DESIGN.md` (which wins over the mockups) and `docs/design/mockups/project/`.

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

## Coverage

To be filled in at the end of the run.

## Not covered

To be filled in at the end of the run.
