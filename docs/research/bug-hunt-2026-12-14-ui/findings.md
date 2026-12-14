# Web UI bug hunt, 14 December 2026 · VM-1959

**12 new tickets** in M33 include one P1, three P2 and eight P3 findings. The P1 is lost text in the Rules editor
during a save. One additional case is covered by VM-1986.

Run `01M9TSMA76FVF4FAX3DVF7NKNJ` audited `8ca73317` in Chromium. Each artifact ID below identifies a screenshot on
VM-1959 unless otherwise noted. The screenshot column gives the width in CSS pixels and the theme of that example.
**Both widths** means 390 × 844 with touch and 1280 × 860 with a mouse. Each finding reproduced in light and dark.
This report contains no product changes.

## Screen coverage

- Built with `pnpm build`. Used the throwaway master from `startSeededMaster` in `e2e/fixtures.ts`, seeded with
  `scripts/seed-ui.mjs`, scheduler disabled. The browser pass used Playwright directly. It collected viewport
  screenshots, console and network failures, rendered text, overflow and phone hit areas. I reviewed contact sheets
  and enlarged individual cases. Phone targets include labels and CSS hit extensions using `smallTargets` in
  `e2e/helpers.ts`.
- **400 baseline captures** covered 100 routes and states in four combinations. These include all 69 entries in
  `STATIC` from `e2e/helpers.ts` at this revision, including aliases, long Cyrillic names, empty results and missing
  pages. The additional 31 were Templates, Updates, Diagnostics, six project settings sections (Integrations, MCP,
  Skills, Prompts, Repos and Danger), all eight integration kinds, global and project pipeline lists and creation,
  Share, task page, drawer, creation, board list and five run tabs.
- Further passes covered node subpages, Workbench Terminal and Browser, phone navigation and controller menus, simple
  mode, model and effort controls, guard level and exception links, work cycle presets, Advanced, notification
  routing, rule versions, glossary hints, usage periods and filters, run profiles and screenshot comparison. Browser
  response fixtures supplied a costly task ($9.90 against a $1 median at a 3× threshold) and paired before/after
  images for both widths. I checked the warning on the board, the explanation on the task and keyboard navigation in
  the viewer.
- Fresh masters without trusted networks covered the five setup steps, invalid code, account dialog with a fake
  credential, project options, ready check with no joined node, opening Nodes, returning to the dashboard checklist
  and signed-out login. No live provider or real first run was started.
- For failure cases below, intercept only the stated request in the browser, leaving other fixture responses intact.
  HTTP 403 gives a terminal error without automatic retries. Also inspected loading states with requests held open.
  The browser’s own service-worker blocking notice and a deliberate invalid setup submission are excluded from the
  defect count.

## Confirmed on the audited build

Each title was checked with `vibem task similar --all`. VM-1977 through VM-1982 had already been marked done by the
time the audit resumed. The observations describe the original build.

| Task | P | Screen and affected widths | Reproduction and symptom | Screenshot |
|---|---|---|---|---|
| VM-1977 | 3 | Glossary, both widths | Open `/glossary`. The definitions render under a shell header saying “Not found”. | 390 dark `01M9TTYY21935HDV1VVPD1FY05` |
| VM-1978 | 3 | Usage, 390 | Open `/usage`. The project selector below the period chips measures 240 × 32 px, below the 44 px touch minimum in DESIGN §6. | 390 light `01M9TTYYW744K5W3XV3SF516XX` |
| VM-1979 | 3 | Projects, 390 | Open `/projects`. The Sort selector and its label together measure 111 × 32 px. | 390 light `01M9TTZ1NE3QZN9CX1Y1WDEA3A` |
| VM-1980 | 3 | Integrations, 390 | Open `/integrations/git`. All eight category tabs have 43 px of clickable height inside their scrolling strip. | 390 dark `01M9TTZ2Q1TN61ENA9N925TT5F` |
| VM-1981 | 3 | Setup, both widths | Visit a fresh master before sign-in. Step one requests `GET /api/v1/templates` and logs HTTP 401 on all four initial loads. Templates work after login. Console log `01M9TV1XXTKZJ4ENM5W4RQ6W0W`. | 390 dark `01M9TV1Y7ASFW69Z3NHJ4HBY36` |
| VM-1982 | 3 | General settings, both widths | Activate “cycle” in the Work cycle heading, then “Cycle” in its subgroup. Two pinned definitions cover the settings together. | 390 light `01M9TV6BWMENB6AXHZS0AMYM24` |
| VM-1987 | 1 | Project Rules, both widths | Save a Test runs rule. Change it, hold the second PUT to `/api/v1/projects/<id>/prompts/rules.test`, then type “Also verify receipts.” and release the PUT. The v2 refresh erases the new sentence and clears Unsaved. Dev runs behaves the same way. | 390 light during save `01M9VDCXEMJZD7CJAHHKXQ881Z`, after `01M9VDCXAQQDFRRMPMC862W14W` |
| VM-1988 | 2 | Task details, both widths | Open `/projects/shop/tasks/SHO-1`. Its one work run costs $0.96. Return 403 for `GET /api/v1/projects/<id>/task-costs` and reload. Cost now says “no run cost yet”. | 390 dark `01M9VDCY129WSWMJVE2QW3V3BE` |
| VM-1989 | 2 | Usage, both widths | At `/usage?project=shop`, return 403 for `GET /api/v1/projects`. The selector shows “All projects” above Shop's $1.56 and 6 runs. The seed totals are $8.88 and 18 runs. A stale slug also leaves “All projects” selected while the query is still filtered. | 390 light `01M9VDCZ5VFX3V60DX5GXW4TFS`, stale slug `01M9VDCZ9SV41HNF66B53S4J11` |
| VM-1990 | 3 | General settings, both widths | Return 403 for `GET /api/v1/accounts`. Scroll to Account priority under Limits, accounts and budget. The card still says “Loading…” after the request terminates. | 390 light `01M9VDD0QGSW4HP0KP85V6PAZ9` |
| VM-1991 | 2 | Notifications, both widths | Supply an enabled ntfy integration with the notify kind, migrated source and no assigned events. Then return 403 for `GET /api/v1/integrations` and reload. The ntfy column disappears from the routing table. The remaining Web push choices look complete, with no error. | 390 light connected `01M9VDD1PP8GB8T8KRT0RKSK5Y`, failed `01M9VDD19KB3QJWQ6PD20210YX` |
| VM-1992 | 3 | General settings, both widths | Focus the underlined Guard word inside Guard level and press Enter. The surrounding label opens “Where the value comes from” and prevents keyboard activation of the glossary hint. | 390 light `01M9VDD292DNS8CE4QR8FTK1EP` |

## Already covered by a later change

**VM-1986 · P3 · Project Rules · both widths, light and dark.** Save a global rule and open the project's Rules
section. Fail only `GET /api/v1/prompts` with 403. On the audited revision the inherited instructions vanish silently
while project rules remain editable. See 390 light with inheritance `01M9VDD2VHRGV4ZPKWJER4TD79` and after the error
`01M9VDD2ZFKJFJ3Q9VBBQH1693`. While this audit was paused, `f23801cf` changed the two queries to a single operation
that propagates the global failure to the panel's error branch. This assessment follows the merged source. I did not
repeat the browser test on that build or open a second ticket.

## Unconfirmed observations

- **Tools and node Tools.** The seed initially advertises a ready node without a connected agent. Reads of its tool
  list returned 409 during that window. Once the node became unreachable, the later desktop pass had no such error.
  This does not establish a defect with a connected node.
- **Work cycle.** Choosing Parallel and then Cheap keeps a hint about the 12-hour direct-mode phase. It explicitly
  describes direct mode. I found no evidence that the parallel scheduler applies that limit incorrectly.
- **Model rules.** A capture immediately after following the project link still showed the model table. The policy
  control mounted during navigation and was present on a direct load. I could not confirm a dead link.
- **Ready check.** With no joined node, “Node ready” and “Run can start” both offer Open Nodes. Both checks are
  unsatisfied and the shortcut worked. Whether to combine these explanations is a design question.

None of these observations was filed as a new bug.
