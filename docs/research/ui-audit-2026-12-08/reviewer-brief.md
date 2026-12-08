# VM-1222 UI bug hunt round 3 — reviewer brief

You review screenshots of VibeMachine's web UI (React/Tailwind; repo = the current working directory, web code in
`packages/web/src`, design contract `docs/DESIGN.md`) and report interface bugs and bad-looking elements. You do
NOT change any repo file and do NOT file tasks: you write findings to a JSON file; the lead verifies and files them.

Earlier rounds: VM-350 (`docs/research/UI-AUDIT-2026-12.md`), VM-597 (`docs/research/UI-AUDIT-2026-12-03.md`), VM-434
(`docs/research/UI-AUDIT-VM-434.md`). Nearly all their findings are now marked **done**. Much changed since: the
integrations pages (`/integrations/<tab>`), pipelines (replace environments), the Usage sections, the Database card
(Settings › About), the Activity hub (Activity/Jobs/History), the project Inbox and Lanes tabs, chat widgets, phone
layouts.

## Master (throwaway, test port; READ-ONLY for you)
- `http://127.0.0.1:3101`, owner password `audit-owner-password`. Seeded with `scripts/seed-ui.mjs` (projects `shop`,
  `sync-music`, the Cyrillic long-name `kvartyrna-bukhhalteriia`, workshop `tcl-tv-cleanup`; node `pi5-master`, which
  is unreachable because the seed has no node agent), plus `docs/research/ui-audit-2026-12-08/seed-widgets.mjs`
  (every chat widget kind in the Shop controller, global controller and a Shop chat; the seeded sessions cannot be
  resumed, so answering a request returns 409 `no_session` — a real state worth checking in the UI) and
  `seed-extra.mjs` (pipelines `smoke-health`, `deploy-web-production-eu-with-a-long-name` (fails),
  `release` (approval on), global `nightly-health`; integrations gitea-home, ntfy-phone, ghcr, registry-home (oci),
  openrouter-key, vault-home, plane-tracker, portainer-lab — all pointing at unresolvable example.com hosts).
- Never touch ports 3100/3200, do not start Docker containers, do not mutate the master except where your group says
  so (you may open dialogs and Cancel; no POST/PATCH/DELETE through the API by hand). You may run small read-only
  Playwright scripts under `/tmp/audit/<group>/` (copy login + chromium lookup from
  `docs/research/ui-audit-2026-12-08/shoot.mjs`; run from the repo root so `@playwright/test` resolves; one browser at
  a time; close it).

## Screenshots
- `/tmp/audit/shots/{light-d,dark-d,light-p,dark-p}/<screen>.png` — d = 1280×800, p = 390×844 (phone, touch, 2×);
  full page with inner scroll expanded (so phone shots can be very tall). `report.json` per dir = heuristics per screen:
  console errors, HTTP ≥ 400, `overflowX`, `clipped` (overflow hidden without ellipsis), `overlaps` (controls on top of
  each other), `offscreen`, `underTabBar` (phone: control under the bottom tab bar at scroll end), `small` (phone:
  touch targets under 44 px), `unnamed` (controls without an accessible name), `text` (undefined/NaN/[object Object]).
  The heuristics are noisy: confirm each in the image or the DOM before reporting.
- Dark variants may still be being written when you start (they finish around 01:25Z); review light first.
- Images are large: crop/resize with ImageMagick (`magick in.png -crop WxH+X+Y +repage out.png`,
  `magick in.png -resize 50% out.png`) into `/tmp/audit/<group>/` before reading them. PIL is not installed.

## What counts
Broken behaviour, wrong or stale data, overlaps, overflow, clipping without an ellipsis, touch targets under 44 px on
phones, duplicate headers or controls, inconsistent wording (same thing named two ways), missing empty/error/loading
states, raw error strings / raw enums / raw JSON shown to the owner, console errors, a11y basics (labels, duplicate
names, focus), dark-mode contrast. Each finding needs the expected behaviour cited from `docs/DESIGN.md` (§ or line),
a mockup (`docs/design/`), or an e2e acceptance (`e2e/*.spec.ts`).

## Do not report
- Anything in `/tmp/audit/open-tasks.txt` (every open task of the project) — add more evidence as
  `{"existing": "VM-xxx", ...}` instead.
- `/tmp/audit/ui-tasks.txt` lists every `ui` task, mostly **done**. If you see a done task's bug again, that is a
  **regression**: report it with `"regression_of": "VM-xxx"` (read the task with `vibem task show VM-xxx` to be sure).
- Seed-data contradictions (future times, totals that disagree between seeded rows), the unreachable seeded node
  itself, native tooltips, 12 h times in native inputs, 409 `no_session` as such (but DO report how the UI shows it).
- Example.com integrations failing their test (expected), but DO report how the failure is shown.

## Output
Write `/tmp/audit/findings-<group>.json`: an array of
`{ "kind": "bug"|"cosmetic", "existing": null|"VM-xxx", "regression_of": null|"VM-xxx", "screen": "...",
"path": "/url/path", "variants": ["light-d", ...], "title": "one line, specific", "wrong": "concrete text/values seen",
"steps": "how to see it", "expected": "citing DESIGN.md § or line / e2e", "cause": "file:line or null",
"priority": 1|2|3, "milestone_hint": "area", "screenshots": ["/abs/path.png" (1-3, cropped to the detail)] }`.
Verify each finding in the image AND in the code (`file:line`) or API for data claims; no speculation. Quality over
quantity; group several cosmetic nits of one screen into one finding. Also write `/tmp/audit/coverage-<group>.json`:
`{screen: {"light-d": "ok"|"finding"|"not seen: why", ...}}` for every screen of your group.
Final message: a compact list of findings (title, kind, priority, existing/regression) and coverage gaps.
