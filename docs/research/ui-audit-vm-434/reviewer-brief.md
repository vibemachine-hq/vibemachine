# VM-434 UI audit follow-up — reviewer brief

You review screenshots of VibeMachine's web UI (React/Tailwind; repo = the current working directory, web code in
`packages/web/src`, design contract `docs/DESIGN.md`) and report interface bugs and bad-looking elements. You do
NOT change any repo file and do NOT file tasks: you write findings to a JSON file; the lead verifies and files them.

This is the third pass. VM-350 (`docs/research/UI-AUDIT-2026-12.md`) and VM-597 (`docs/research/UI-AUDIT-2026-12-03.md`)
already audited every screen at 1280/390 px, light/dark. **Read the VM-597 report's findings tables first.** Your
job is only what those passes could not see (your group below).

## Masters (throwaway, test ports; owner password `audit-owner-password`; READ-ONLY for you)
- `http://127.0.0.1:3101` — seeded (`scripts/seed-ui.mjs`) **plus bulk** (`docs/research/ui-audit-vm-434/seed-bulk.mjs`):
  project `shop` has 420 more tasks, 9 milestones (one 180-char title), 320 runs, 260 inbox items, 320 memory entries,
  a reference repo with a 300-char URL; a node `build-server-in-the-basement-next-to-the-washing-machine-0123`; an
  account with a long name; a project `unbroken-name` whose name is one 160-char word. Task 1 of the bulk has a
  360-char title, task 2 an unbroken word, task 3 a long URL; items every 25th/40th have long titles/bodies.
- `http://127.0.0.1:3102` — plain seeded (same data as VM-597's `:3101`).
- Never touch ports 3100/3200, do not start Docker containers, do not mutate the masters (no POST/PATCH/DELETE).
  You may run small read-only Playwright scripts under `/tmp/audit/<group>/` (copy login + chromium lookup from
  `docs/research/ui-audit-vm-434/gaps.mjs`; run from the repo root so `@playwright/test` resolves).

## Screenshots
- Wide group: `/tmp/audit/wide/{light-w1440,dark-w1440,light-wide}/<screen>.png` (1440×900 light/dark, 1920×1080
  light; full page with inner scroll expanded) + `report.json` per dir (console errors, HTTP ≥ 400, overflowX,
  clipped, overlaps, offscreen — noisy heuristics, confirm in the image).
- Lists group: `/tmp/audit/gaps/lists/{light-d,dark-d,light-p,dark-p}/<name>.png` (+ `<name>-end.png` = viewport at
  the end of the list after scrolling every scroller to its end; `-end-more` after one "Load more") + `notes.json`.
- Images are large: crop/resize with ImageMagick (`magick in.png -crop WxH+X+Y +repage out.png`, `magick montage`)
  into `/tmp/audit/<group>/` before reading them; PIL is not installed.

## Do not report
`/tmp/audit/open-tasks.txt` lists every open task (key, status, title) and the not-yet-filed bulk findings of the
earlier passes. If you see more evidence for one of them, add `{"existing": "VM-xxx" or "bulk:<title start>", ...}`
instead of a new finding. Also skip: seed-data contradictions (future times, totals that do not add up between seeded
rows), native tooltips, 12 h times in native inputs, and anything the VM-597 report lists as "Not reported on purpose".

## Output
Write `/tmp/audit/findings-<group>.json`: an array of
`{ "kind": "bug"|"cosmetic", "existing": null|"VM-xxx", "screen": "...", "path": "/url/path",
"variants": ["light-w1440", ...], "title": "one line, specific", "wrong": "concrete text/values seen",
"expected": "citing DESIGN.md § or line", "cause": "file:line or null", "priority": 1|2|3,
"screenshots": ["/abs/path.png" (1-3, cropped if the detail is small)] }`.
Verify each finding in the image (and in code/API for data claims); no speculation. Quality over quantity.
Final message: a compact list of findings (title, kind, priority, existing).
