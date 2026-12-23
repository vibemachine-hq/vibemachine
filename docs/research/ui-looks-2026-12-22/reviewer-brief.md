# UI looks audit VM-2224: brief for the area reviewers

You review how VibeMachine's web UI **looks** (React/Tailwind, code in `packages/web/src`) for one area and write confirmed findings to a JSON
file. The lead checks every finding on its screenshot and files the tasks. You change no repo file and file no task. The working directory is the
repo root. The repo is public: a security hole goes only into your final answer, never into a file below `docs/`.

## Question
On every screen, tab, drawer, dialog, menu, popover, empty/loading/error state of your area, at 390, 768, 1280 and 1920 px, light and dark, simple
and expert mode, with little and with much data, what looks bad?
- **Does not fit**: cut or overlapping text, columns squeezed to a few letters, sideways scroll, buttons wrapping badly, content under sticky bars,
  dialogs taller than the screen.
- **Placed wrong**: misaligned rows and controls, uneven spacing, actions far from what they act on, main action hard to find, wrong order, big
  empty areas, layout that jumps while loading.
- **Too much**: the same fact twice, raw ids and keys, badges and hints nobody needs, long explanations, too many buttons at one level, rows of rare
  settings. Say what to remove, fold or move.
- **Inconsistent**: the same thing drawn or named differently on two pages, one-off colours, sizes and components, weak contrast, small touch targets.

Not wanted: broken behaviour (VM-2223 hunted it and filed VM-2503..VM-2735), matters of taste without an argument, seed-data oddities, the seeded
node being unreachable as such, findings that are already a task.

## Read first
1. `docs/research/ui-looks-2026-12-22/findings.md`: part 1's **candidates**. Confirm, correct or reject every one the lead names for your area.
2. The parts of `docs/DESIGN.md` about your area (grep it, the file is long). A choice recorded there as an owner decision is not a finding. Where
   DESIGN.md itself causes the problem, say so in the finding.
3. `/tmp/looks/all-tasks.txt`: every task of the project (`KEY status Pn [labels] title`). Grep it for each finding, and check the best hits with
   `vibem task similar "<title>"` or `vibem task show <KEY>`. Open task = duplicate: drop it. Done task whose problem is back = `regression_of`.

## Masters (throwaway, shared by all reviewers)
- `http://127.0.0.1:3101` = **expert** mode, `http://127.0.0.1:3102` = **simple** mode, password `hunt-owner-password`, same seed: `shop`,
  `sync-music`, a long Cyrillic project, the workshop `tcl-tv-cleanup`, and `bulk` with 150+ tasks and runs. `ui_mode` is one setting per master:
  **never change it**, so run `shoot.mjs` with `expert` only on 3101 and `simple` only on 3102.
- Open dialogs, menus and drawers, type into them, then cancel. Do not save, delete or answer anything on these two masters. Who needs to
  change data starts an own master: `docs/research/bug-hunt-2026-12-22-ui/start-master.sh <port> /tmp/m<port> bulk` as a background job on the port
  the lead gave you, and stops it at the end.
- The machine is shared: one browser at a time, at most 3 tabs, every script done in about a minute.

## Tools
- Screenshots already taken: `.playwright-mcp/looks/<width>-<mode>-<theme>/<screen>.png` (what a user sees first) and `…-tall/<screen>.png` (the whole
  page), widths 390, 768, 1280 (light), dark and 1920 arrive later. Measurements of the same screens: `/tmp/looks-log/<mode>-<width>-<shard>.txt`,
  noisy: believe a line only after you saw it.
- `node docs/research/ui-looks-2026-12-22/pair.mjs <out.png> <scale> <max-height> <dir,dir> <screen>…` puts several shots on one sheet. **Look at
  sheets, not at single shots**: 4 to 8 screens at scale 0.6 to 0.75 each. An image costs you context, so choose them; read no image twice.
- For dialogs and menus write small Node scripts in `/tmp/looks/<area>/` that import `/…/docs/research/bug-hunt-2026-12-22-ui/lib.mjs` by its absolute
  path (`login`, `api`, `launch`, `context`, `go`, `quiet`; see `shoot.mjs` for the use). Take many states in one script, then one sheet.
- Never run `playwright test`, the test suite, a build or `git` commands that write.

## Output
`/tmp/looks/<area>/findings.json`, written as you go (your session may end at any time):
`{"findings": [ … ], "rejected": [{"candidate": "…", "why": "…"}], "owner_choice": [{"what": "…", "recommendation": "…"}], "covered": "screens, states, widths, themes and modes you looked at", "not_covered": "…"}`.
One finding:
`{"id": "<AREA>-01", "severity": "P2", "title": "<page>: <what is wrong, plain words, one line>", "screen": "Settings › Secrets", "path": "/settings?section=secrets",
"widths": "1280", "themes": "any", "mode": "expert", "wrong": "what is seen, with measured numbers and the exact texts", "propose": "what it should look like instead, concrete enough to
build", "cause": "file:line and why, read in the code", "paths": ["packages/web/src/pages/…"], "shots": ["<png below /tmp/looks/<area>/, cropped to the problem, 1 to 3>"], "dup": "what you grepped and
which tasks are near but different", "regression_of": null}`.
- P1: a screen or its main action cannot be used at a normal width. P2: hurts on a page people use often. P3: small.
- **One finding per page or shared component**: put the small ones of one page together as a numbered list in `wrong` and `propose`, so one dev run
  fixes them in one go. Do not mix pages. Aim at the 10 to 20 most valuable findings, best first; leave out what nobody would notice.
- Every finding is seen on a screenshot **and** traced to its code. The crop shows the problem at readable size (at most about 1,300 px wide).
- Plain words in titles and texts, no jargon, no dashes as punctuation. Someone who did not see your session must understand it.
- Final answer: under 250 words: number of findings by severity, the three most valuable, what you did not cover.
