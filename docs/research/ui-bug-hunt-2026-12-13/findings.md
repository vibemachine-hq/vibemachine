# UI bug hunt 2026-12-13 (VM-1722)

Built tree of `develop` at 876deb4e (`pnpm build`), seeded throwaway masters (`scripts/seed-ui.mjs`, the e2e seed),
headless Chromium driven by playwright-core. Two passes:

1. **Automatic sweep**: 60 pages × 1440/390 px × light/dark (240 page loads): screenshot, console errors and
   warnings, page errors, responses ≥ 400, failed requests, horizontal scrolling, elements past the viewport, raw
   placeholders (`undefined`, `NaN`, `[object Object]`, `Invalid Date`, `null`), text cut without an ellipsis, load time.
2. **Review and flows** in three areas (shell and global pages, project pages, global settings): every screenshot
   looked at, the main flows clicked at 1440 and 390 px in both themes (dialogs, drawers, filters, tabs, create/cancel).

No fixes in this task: every finding is its own M30 bug (labels `ui`, `bug-hunt`) with its screenshot as an artifact
(`vibem task attach` is refused for a run's token on other tasks, so `vibem artifact add --task <KEY>` was used).

## Findings

| Key | P | Page | Defect | Width / theme |
|---|---|---|---|---|
| VM-1815 | 2 | Project › Automation | **+ Runbook** and **+ Schedule** do nothing while their section is empty (the dialog lives among the section's rows), so a project's first runbook or schedule cannot be added | all |
| VM-1816 | 3 | Project › Chats → Controller | the redirect lands scrolled ~55 px down: the "Chats moved" notice is under the top bar | 390 |
| VM-1817 | 3 | Dashboard | the Runs card's sub-line ("running · no node ready · 3 on unr…") is cut | 1280, 1440 |
| VM-1818 | 3 | Activity › Jobs | "queued 2 min ago" runs into the card border | all |
| VM-1819 | 3 | Projects › New project | template names and descriptions are cut and readable only on hover (not on a phone) | all |
| VM-1820 | 3 | Pipelines › New pipeline | save errors show raw schema paths (`steps.0.target.ssh.host`), no field is marked | all |
| VM-1821 | 3 | Usage › by account | the per-account limit chart ignores the selected range (same time at both ends, no line) | all |
| VM-1822 | 3 | Dashboard, Activity, More | card/row links far below 44 px touch targets (e.g. "all" 13×17 px) | 390 |
| VM-1823 | 3 | Search | inbox snippets show raw Markdown (regression of VM-379) | all |
| VM-1824 | 3 | Inbox | `?item=<unknown id>` is ignored silently (400/404 only in the console) | all |
| VM-1825 | 3 | Activity › Jobs drawer | "Next attempt" uses the browser's US date and 12 h clock | all |
| VM-1826 | 3 | Workshop › Runbooks | a refused Run (409) puts its error beside the button: on the phone the name column shrinks to one letter per line | 390, 1440 |
| VM-1827 | 3 | Project › Board | phone search placeholder cut to "Searc"; the count shows a bare "2" | 390 |
| VM-1828 | 3 | Settings › Preview DNS | card title cut to "Preview D…" | 390 |
| VM-1829 | 3 | Settings › API tokens | scope options mix "owner"/"Controller"/"controller · <slug>" (case, slugs, global vs project unclear) | all |
| VM-1830 | 3 | Settings › Tools | "Install on <node>" enabled while the node is unreachable; fails with 409 | all |
| VM-1831 | 3 | Settings › Updates | a failed check shows "Checked just now", the failure and "No release found" together | all |
| VM-1832 | 3 | Settings › General (Advanced) | the Provider control shows raw ids ("gemini", "openrouter") beside "Claude · Codex" | all |
| VM-1833 | 3 | Settings › Recent changes (VM-1751) | the Revert dialog does not name the value a key falls back to; "not set" vs "inherited" mixed; raw ids ("builtin") | all |

Duplicates not re-filed: chart cards jumping on hover on Usage (VM-1741).

## Console errors and failed requests

None on any normal page load (240 loads). Seen only after actions or on invalid links, each covered above:

| Page | Request | Note |
|---|---|---|
| `/inbox?item=<unknown>` | `GET /api/v1/inbox/<id>` 400/404 | nothing shown to the user (VM-1824) |
| `/pipelines/_new` | `POST /api/v1/pipelines` 400 | raw schema errors (VM-1820) |
| Settings › Tools | `POST /api/v1/nodes/<id>/tools/<tool>/update` 409 | node unreachable (VM-1830) |
| Workshop › Runbooks | `POST /api/v1/runbooks/<id>/run` 409 | node unreachable; layout breaks (VM-1826) |
| `/nodes/nope` | `GET /api/v1/nodes/nope` 404 | expected; the page says "Node not found" |

## Checked and not bugs

- Text cut hits of the automatic check on `(done)`, `(yes)`, `, sorted descending`, "Node … not connected",
  "Actions" headers: visually hidden screen-reader text.
- Raw `null`/`undefined` hits: the History diff (`null` is the value), About (SQL of a slow query), Prompts (the
  prompt text itself mentions `undefined`).
- Phone top bar hiding on scroll: by design (VM-1625). Icon-only Run buttons on the phone: labelled.
- `/integrations/<unknown tab>` redirects to Git silently; nothing links to such URLs.

Seed oddities (data of `seed-ui.mjs`, not UI defects): a chat run "started 14 min ago · 20m · ended just now";
transcript counts higher than the messages shown; a schedule saying "the project is paused" in an active project; a
workshop "summary of the last chat" beside "No chats yet".

Not checked: drag and drop on boards, submitting destructive dialogs (delete, archive, danger switches, tokens,
backups), pipeline-run detail (the seed has no pipeline runs), Recent changes "Show more" (> 10 changes).

## Pages of the automatic sweep

Slowest of the four loads (ms) and console/request problems on load.

| Page | Path | Slowest load (ms) | Problems |
|---|---|---|---|
| dashboard | `/` | 2012 | 0 |
| inbox | `/inbox` | 1490 | 0 |
| activity | `/activity` | 1318 | 0 |
| activity-jobs | `/activity/jobs` | 1286 | 0 |
| activity-history | `/activity/history` | 1258 | 0 |
| projects | `/projects` | 1339 | 0 |
| global-controller | `/controller` | 1581 | 0 |
| p-controller | `/projects/shop/controller` | 1595 | 0 |
| p-board | `/projects/shop/board` | 1451 | 0 |
| p-board-list | `/projects/shop/board?view=list` | 1504 | 0 |
| p-board-lanes | `/projects/sync-music/board?view=lanes` | 1508 | 0 |
| p-board-milestones | `/projects/shop/board?view=milestones` | 1403 | 0 |
| p-runs | `/projects/shop/runs` | 1428 | 0 |
| p-workbench | `/projects/shop/workbench` | 1300 | 0 |
| p-memory | `/projects/shop/memory` | 1392 | 0 |
| p-automation | `/projects/shop/automation` | 1348 | 0 |
| p-settings | `/projects/shop/settings` | 1521 | 0 |
| p-settings-repos | `/projects/shop/settings?section=repos` | 1371 | 0 |
| p-settings-secrets | `/projects/shop/settings?section=secrets` | 1368 | 0 |
| p-settings-tools | `/projects/shop/settings?section=tools` | 1713 | 0 |
| p-settings-permissions | `/projects/shop/settings?section=permissions` | 1775 | 0 |
| p-settings-danger | `/projects/shop/settings?section=danger` | 1616 | 0 |
| p-chats | `/projects/shop/chats` | 1676 | 0 |
| p-containers | `/projects/shop/containers` | 1369 | 0 |
| p-inbox | `/projects/shop/inbox` | 1267 | 0 |
| workshop | `/projects/tcl-tv-cleanup` | 1304 | 0 |
| workshop-runbooks | `/projects/tcl-tv-cleanup/runbooks` | 1259 | 0 |
| long-board | `/projects/kvartyrna-bukhhalteriia/board` | 1403 | 0 |
| long-memory | `/projects/kvartyrna-bukhhalteriia/memory` | 1453 | 0 |
| nodes | `/nodes` | 1345 | 0 |
| node-detail | `/nodes/pi5-master` | 1464 | 0 |
| pipelines | `/pipelines` | 1308 | 0 |
| integrations-git | `/integrations/git` | 1449 | 0 |
| integrations-accounts | `/integrations/accounts` | 1432 | 0 |
| integrations-other | `/integrations/other` | 1553 | 0 |
| usage | `/usage` | 1562 | 0 |
| usage-tokens-30d | `/usage?range=30d&metric=tokens&by=model` | 1771 | 0 |
| usage-accounts | `/usage?by=account` | 1526 | 0 |
| more | `/more` | 1205 | 0 |
| settings | `/settings` | 1413 | 0 |
| settings-advanced | `/settings?advanced=1` | 1691 | 0 |
| settings-permissions | `/settings/permissions` | 1224 | 0 |
| settings-tools | `/settings/tools` | 1248 | 0 |
| settings-secrets | `/settings?section=secrets` | 1400 | 0 |
| settings-tokens | `/settings?section=tokens` | 1376 | 0 |
| settings-notifications | `/settings?section=notifications` | 1413 | 0 |
| settings-automations | `/settings?section=automations` | 1495 | 0 |
| settings-skills | `/settings?section=skills` | 1392 | 0 |
| settings-prompts | `/settings?section=prompts` | 1472 | 0 |
| settings-mcp | `/settings?section=mcp` | 2143 | 0 |
| settings-templates | `/settings?section=templates` | 1347 | 0 |
| settings-updates | `/settings?section=updates` | 1448 | 0 |
| settings-diagnostics | `/settings?section=diagnostics` | 1364 | 0 |
| settings-about | `/settings?section=about` | 1490 | 0 |
| settings-preview | `/settings?section=preview` | 1267 | 0 |
| settings-danger | `/settings?section=danger` | 1458 | 0 |
| search-cyrillic | `/search?q=%D0%BB%D1%96%D1%87%D0%B8%D0%BB%D1%8C%D0%BD%D0%B8%D0%BA` | 1486 | 0 |
| search-empty | `/search?q=zzzz-no-such-thing` | 1464 | 0 |
| not-found | `/no-such-page` | 1467 | 0 |
| project-not-found | `/projects/no-such-project/board` | 1603 | 0 |
