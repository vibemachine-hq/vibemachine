# VM-350 UI audit — reviewer brief

You review screenshots of VibeMachine's web UI (React/Tailwind; repo at
/home/agent/.local/share/vibemachine/node-prod/workspaces/vibe-machine/sessions/01M8TB1F4AA8GTV1ZHTZN23QY2/ws, web
code in packages/web/src) and report interface bugs and bad-looking elements. You do NOT change any repo file and
do NOT file tasks — you write findings to a JSON file; the lead files them.

## Material
- Seeded master (scripts/seed-ui.mjs data; long Cyrillic names, live/ended runs, one node `pi5-master`, projects
  `shop`, `sync-music` (lanes), `kvartyrna-bukhhalteriia` (long Cyrillic name), `tcl-tv-cleanup` (workshop)):
  http://127.0.0.1:3113, owner password `audit-owner-password`. Treat it as READ-ONLY (other reviewers use it).
- Empty master (one empty project `shop`): http://127.0.0.1:3112, same password — for empty states.
- Screenshots (full page, inner scroll expanded): /var/tmp/VibeMachine-shots/audit/<theme>-<vp>/<screen>.png and
  /var/tmp/VibeMachine-shots/audit-empty/<theme>-<vp>/<screen>.png, theme light|dark, vp d (1280×800) | p (390×844,
  touch, DPR 2). Each dir has report.json per screen: console errors, HTTP >= 400, overflowX (px of horizontal page
  overflow), clipped (text cut by overflow:hidden without ellipsis), overlaps (overlapping controls), offscreen.
  The heuristics are noisy — confirm every one in the image before reporting.
  Phone passes may still be running: wait until `grep -q DONE /tmp/audit/s-lp.log && grep -q DONE /tmp/audit/s-dp.log`
  (use a bounded wait loop with `until ...; do sleep 5; done` and a timeout; empty pass: DONE in /tmp/audit/s-empty.log).
- For states the static shots lack (open drawers/dialogs/menus, hover, long text, many items, errors) you may write a
  small Playwright script under /tmp/audit/<your-group>/ (ESM .mjs; run it from the repo root so
  `import { chromium } from '@playwright/test'` resolves; copy the login + chromium lookup from
  docs/research/ui-audit-2026-12/shoot.mjs; theme via `colorScheme`). If you need to MUTATE data (create long names,
  many items, errors), do it on your own throwaway master: `/tmp/audit/start-master.sh <port> /tmp/audit/data-<group>`
  (seeded copy; ports: group B 3114, C 3115, D 3116, E 3117, F 3118, G 3119; check the port is free first), run it
  with run_in_background and kill it when done. Never touch ports 3100/3200. Do not start Docker containers.
- Contract: docs/DESIGN.md (wins), docs/design/mockups/project/<Screen>.dc.html (static HTML artboards),
  docs/design/CONFORMANCE.md and docs/design/CLICK-QA.md (earlier audits — skip what they list as known/accepted).

## What to look for
(a) bugs: broken behaviour, wrong or contradictory data (cross-check numbers between screens and with the API at
/api/v1/...), overlaps, clipping, text running off cards, dead or misleading controls, console errors / failing
requests, wrong empty states, layout breaking at 390 px; (b) things that look bad: misalignment, inconsistent spacing
or typography, cramped or oddly empty layouts, unreadable colours/contrast (especially dark vs light differences),
inconsistency with DESIGN.md tokens/components/screen specs or the mockups. Check every screen of your group at all
four variants (light-d, dark-d, light-p, dark-p). Find the cause in packages/web/src when it is cheap (file:line).

## Do not report (already filed — skip duplicates)
/tmp/audit/open-tasks.txt lists every open task (key, status, title). In particular the audit already filed
VM-352..361, VM-365..374, VM-376..385 (tab overflow at 1280, kanban card key wrap, quiet-hours inputs, tools chips,
offline pill clipped, 4/1 run slots, search highlight, notification duplicates, account order editors, 12 h times,
usage tokens tile, touch targets < 44 px, transcript owner bubble, raw markdown backticks in fix hints, skills
markdown, run page empty texts, read-only banner, CPU 0% disconnected, ?tab=live highlight, inbox phone hint,
dashboard limited pill, run summary title, search/history/palette/dashboard/projects/transcript cosmetics) and
VM-330 runs list Cost column, VM-286 queued chip, VM-334 environment card, VM-339 waiting cards, VM-342/343 stale
bundle, VM-348 account colours, VM-249 segmented switchers/toggles, VM-221/362/363 node detail redesign, VM-299
duplicate owner messages, VM-162 status bar/compaction. If you see more evidence for one of those, add it as
{"existing": "VM-xxx", ...} instead of a new finding.

## Output
Write /tmp/audit/findings-<group>.json: an array of
{ "kind": "bug"|"cosmetic", "existing": null|"VM-xxx", "screen": "...", "path": "/url/path",
  "variants": ["light-d", ...], "title": "one line, specific", "wrong": "what is wrong (concrete text/values seen)",
  "expected": "what is expected, citing DESIGN.md §/line or mockup file", "cause": "file:line or null",
  "priority": 1|2|3 (1 = blocks or misleads, 2 = other bugs, 3 = pure polish),
  "screenshots": ["/abs/path.png", ...] (1-3 best, crop with python PIL into /tmp/audit/<group>/ if a detail is
  small — `python3 -c 'from PIL import Image'` may be missing; then reference full shots) }.
Bugs: one entry each. Cosmetics: one entry per finding; the lead groups them per screen. Be specific and verify each
finding in the image (and in code/API when it is about data); no speculative findings. Quality over quantity, but
do look carefully at every variant. Final message: a compact list of your findings (title, kind, priority,
existing?), plus the screens you checked and any you could not.
