# Simple-mode density: what a non-expert page should show (VM-2180)

## 1. Question

The owner asked on 2026-12-21: "in non-expert mode, don't overload pages with extra data; this needs research too"
(task VM-2180). VM-1779 added a simple and an expert interface mode. This report walks every page that simple mode
still shows and decides, for each visible element, whether simple mode keeps it, shows it on demand or hides it. It
ends with one implementation task per page group.

## 2. Current state

- **The mode.** `packages/web/src/ui/uiMode.ts:40` (`useUiMode()`, `useSimple()`) reads the owner preference
  (`GET|PATCH /preferences {ui_mode}`). It is cached in localStorage `vm-ui-mode`. New installs start simple.
- **What simple mode changes today.** Only navigation and whole concepts:
  - the sidebar and its entries (`packages/web/src/shell/Shell.tsx:333`, `:986`);
  - the project tabs and the top bar (`packages/web/src/pages/ProjectPage.tsx`, `ProjectTopBar.tsx`);
  - the Lanes board view (`board/BoardPage.tsx`);
  - the advanced fields of the task form (`board/TaskForm.tsx`);
  - the advanced settings groups (`settings/SettingsGroups.tsx`, `ui/ConfigEditor.tsx`).
- **What it does not change.** The content of the pages that stay visible is the same in both modes. The before
  screenshots and the counts show this: `metrics-simple.json` and `metrics-expert.json` give nearly the same numbers
  per page. Only the navigation, the board views and the settings groups differ.

## 3. Method

- **The master.** A seeded throwaway master, built from this tree: `../bug-hunt-2026-12-15-ui/start-master.sh 3102
  <dir> seed`, which uses the e2e seed `scripts/seed-ui.mjs`.
- **The walk.** `walk.mjs` covers the 20 pages and dialogs in `pages.json`, in simple and in expert mode, at 1280 and
  390 px. It writes:
  - full-page screenshots to `shots/<page>-<mode>-<w>.webp`;
  - the visible text to `text/`;
  - counts of buttons, links, inputs, columns, badges, monospace runs, ids, token figures and words to
    `metrics-<mode>.json`.
- **The flows walked:**
  - new project (`new-project`);
  - add a task (`new-task`);
  - watch a run (`run-live`, `run-ended`);
  - answer an inbox item (`inbox-item`);
  - chat with the controller (`controller`, `project-controller`);
  - check usage (`usage`).
- **The decisions.** Each element gets one of three:
  - **keep**: a non-expert needs it for the page's main question;
  - **on demand**: it moves behind a "Details" toggle, an expand or a hover;
  - **expert only**: simple mode hides it.
- **Mockups.** `mockup.mjs` applies the per-page rules in `mockups/<page>.json` to the live page in simple mode. It
  writes two images per page:
  - `shots/<page>-annotated-<w>.webp`: expert-only elements in red, on-demand elements in amber;
  - `shots/<page>-mockup-<w>.webp`: both hidden, which shows the slimmed page.

  The script also prints the counts after slimming.
- **Image caveats.**
  - The tools write PNG; the committed shots were re-encoded to WebP (quality 0.82) to keep the folder small, except six
    phone shots of the settings pages that are taller than the WebP limit of 16,383 px.
  - The phone mockups are full-page captures, so the bottom navigation bar shows in the middle of a tall image.
  - The counts in `metrics-*.json` count `role=button` elements as well as `<button>`. The slimmed counts count only
    `<button>`, so the button drop is slightly overstated.
  - The word counts of the two settings pages include about 420 time-zone names from a closed select.

## 4. Findings

Simple mode answers "which concepts exist?", but not "what does this page tell me?". Every page that stays visible
shows the same engineering detail as in expert mode. Expert and simple word counts differ by less than 5 % per page.

| Area | What a non-expert sees today | Examples |
|---|---|---|
| Identifiers | Raw ids and internal handles next to the entity's real name | `run s4q4qc17`, `by run:01MA…`, `shop · prio 0`, the config key under every setting |
| Accounting | Model names, effort, token in/out/cache and cost on every run row, card and chat turn | runs table, run view, Live runs cards, controller chat |
| Internal process | Cycle, phase, lane, gate, verdict, attempts, run profile, merge conflicts | project header "Dev phase · 38 min of 4 h", the `lane A` badge on the run view although simple mode hides lanes, Work cycle panel |
| Machine admin | Node CPU, memory, disk and per-node logins | dashboard Nodes card, Usage › Nodes, the AI accounts Nodes column |
| Duplicates | The same data twice on one page | Usage: cost per project in Breakdown and in "Where the money goes"; workshop: chat summary repeats "Where we left off" |
| Missing essentials | What a non-expert needs is absent | runs list: no task title; run view on phones: the task card is hidden below `lg` in both modes (`RunPage.tsx:730`) |
| Wording | Mode names and internal terms | `dev`/`test`/`ctrl` marks in the sidebar, "confirms itself in", `default`, "sleeping", "Fresh context", "effort" |

Per page, the tables in `pages/` give each visible element, the decision (keep / on demand / expert only), the
reason and the plain wording:

- [A: dashboard, projects, New menu, workshop overview, More](pages/A-dashboard-projects.md)
- [B: project header, sidebar marks, board, task drawer, New task](pages/B-project-board-task.md)
- [C: runs list, live run, ended run](pages/C-runs.md)
- [D: Needs me, Inbox, inbox item, global and project controller chat](pages/D-inbox-controller.md)
- [E: Usage, AI accounts, Settings › General, Project settings › General](pages/E-usage-settings.md)

Each page section links its before shots (`shots/<page>-simple-*.webp`, `-expert-*.webp`), its annotated shots (red =
expert only, amber = on demand) and its mockups.

### Counts before and after (simple mode, seeded demo data)

| Page | Group | Expert words (1280) | Simple today: buttons / words (1280) | Slimmed: buttons / words (1280) | Simple today → slimmed words (390) |
|---|---|---|---|---|---|
| [dashboard](pages/A-dashboard-projects.md) | A | 497 | 2 / 506 | 2 / 310 | 513 → 306 |
| [projects](pages/A-dashboard-projects.md) | A | 120 | 11 / 120 | 7 / 78 | 120 → 72 |
| [project-controller](pages/D-inbox-controller.md) | D | 234 | 14 / 231 | 9 / 167 | 97 → 67 |
| [board](pages/B-project-board-task.md) | B | 123 | 16 / 110 | 14 / 68 | 57 → 46 |
| [task](pages/B-project-board-task.md) | B | 388 | 30 / 375 | 24 / 255 | 182 → 173 |
| [runs](pages/C-runs.md) | C | 219 | 22 / 216 | 15 / 126 | 179 → 59 |
| [run-live](pages/C-runs.md) | C | 239 | 23 / 236 | 18 / 163 | 76 → 32 |
| [run-ended](pages/C-runs.md) | C | 86 | 10 / 83 | 8 / 50 | 21 → 18 |
| [needs-me](pages/D-inbox-controller.md) | D | 256 | 26 / 255 | 24 / 229 | 256 → 229 |
| [inbox](pages/D-inbox-controller.md) | D | 558 | 69 / 556 | 49 / 321 | 482 → 319 |
| [inbox-item](pages/D-inbox-controller.md) | D | 644 | 70 / 642 | 49 / 339 | 568 → 349 |
| [controller](pages/D-inbox-controller.md) | D | 124 | 11 / 124 | 5 / 57 | 85 → 54 |
| [usage](pages/E-usage-settings.md) | E | 853 | 29 / 853 | 8 / 252 | 717 → 252 |
| [accounts](pages/E-usage-settings.md) | E | 196 | 20 / 196 | 14 / 75 | 204 → 77 |
| [settings](pages/E-usage-settings.md) | E | 1707 | 60 / 1643 | 38 / 910 | 1674 → 926 |
| [project-settings](pages/E-usage-settings.md) | E | 1894 | 63 / 1832 | 40 / 970 | 1803 → 924 |
| [workshop](pages/A-dashboard-projects.md) | A | 232 | 15 / 232 | 10 / 133 | 208 → 122 |
| [more](pages/A-dashboard-projects.md) | A | 20 | 3 / 10 | 3 / 10 | 10 → 10 |
| [new-project](pages/A-dashboard-projects.md) | A | 150 | 14 / 150 | 9 / 89 | 150 → 83 |
| [new-task](pages/B-project-board-task.md) | B | 159 | 4 / 20 | 4 / 15 | 20 → 15 |

Across the 20 views at 1280 px, simple mode shows about 8,390 words today. The slimmed pages show about 4,620, a cut of
about 45 %. Expert mode stays as it is.

## 5. Options

1. **Ad-hoc `useSimple()` checks in each component.**
   - Pros: the smallest change per page; VM-1779 already does this for navigation.
   - Cons: about 40 components get their own `if (simple)` checks. Plain wording drifts between pages: the page
     reports already proposed two different words for the `dev` mode. Each page needs its own tests for both modes.
2. **CSS only.** A `data-expert` attribute on elements, hidden under `html[data-ui-mode=simple]`.
   - Pros: cheap and declarative.
   - Cons:
     - The data is still fetched and rendered.
     - Grids and tables misalign when cells disappear: the Projects table and the runs columns did so in the mockups.
     - It cannot reword, fold or reorder.
     - It cannot add what is missing (task titles, an "invalid login" state).
   - Use: only for single badges.
3. **Shared primitives, then page tasks (recommended).** A small kit in `packages/web/src/ui/`:
   - `<ExpertOnly>`: renders nothing in simple mode.
   - `<OnDemand label="Details">`: a fold in simple mode, rendered open and unwrapped in expert mode.
   - `usePlain()` / `plainTerm(term, mode)`: one glossary of the internal terms (run modes, cycle, gate, effort,
     sleeping, default…) and their simple-mode words. Expert mode keeps the current words.
   - A test helper that renders a component in both modes.

   Each page group then uses the kit.
   - Pros: wording stays consistent, expert mode is unchanged by construction (the primitives are pass-through), the
     tests stay small, and the page tasks can run in parallel.
   - Cons: one more small task first.

All three fit DECISIONS and the owner's VM-1779 plan. None adds a dependency or a licence question.

## 6. Recommendation

Option 3. First a foundation task: the kit plus the glossary, with the run-mode words fixed once. Then one task per
page group (A–E, two tasks where a group has two distinct screens). The run view's phone task card is a bug in both
modes and gets its own bug task.

**Rules for every page task:**

- **Hide in simple mode:**
  - raw ids, where the entity link keeps its name (VM-2156);
  - model, effort and tokens;
  - node and machine data, unless something is broken;
  - analytics panels;
  - config keys and provenance badges.
- **On demand:** cost, node · account, history sections and rarely used actions.
- **Keep:** what the page's main question needs, every warning and error, and every primary action.

## 7. Phased plan

Each step ships on its own. Filed in M33; VM-2198…VM-2206 depend on VM-2197 and can then run in parallel:

1. VM-2197 · Foundation: `ExpertOnly`, `OnDemand`, the plain-terms glossary and a both-modes test helper.
2. VM-2198 · Project header and sidebar marks: seen on every project tab, so the biggest effect.
3. VM-2200 runs list, VM-2201 run view; VM-2207 the phone task card bug (both modes, no dependency).
4. VM-2199 · Board cards, task drawer and New task › More fields.
5. VM-2202 · Needs me and Inbox.
6. VM-2203 · Controller chat, global and per project.
7. VM-2204 · Dashboard, Projects, the New menu and the workshop overview.
8. VM-2205 · Usage and AI accounts.
9. VM-2206 · Settings and Project settings › General rows (complements VM-1758: that task chose the controls, this one trims
   what surrounds them).

## 8. Open questions for the owner

- **Reports and digests in simple mode.** Simple mode has no Inbox entry. Needs me lists only what waits for an
  answer, so reports, digests and update notices cannot be reached from simple navigation. Should Needs me get a
  "For your information" section, or should the Inbox come back to simple navigation? Asked as inbox item 01MACMYSKR1G150FY1ZQVTHQEP (group `VM-2180-simple`; default a).

## 9. Sources

- Inside facts:
  - `packages/web/src/ui/uiMode.ts:1-60`;
  - `packages/web/src/shell/Shell.tsx:333`, `:986`;
  - the `useSimple()` callers (`ProjectPage.tsx`, `ProjectTopBar.tsx`, `board/BoardPage.tsx`, `board/TaskForm.tsx`,
    `settings/SettingsGroups.tsx`, `ui/ConfigEditor.tsx`);
  - task VM-1779 (simple mode), VM-1758 (Basic settings v2) and VM-2156 (entity links);
  - the per-page source references in `pages/*.md`.
- The material: the seed `scripts/seed-ui.mjs`; `walk.mjs`, `mockup.mjs`, `pages.json`, `metrics-*.json`, `text/`,
  `shots/` in this folder.
- No outside sources were needed: the question is about this product's own pages.
