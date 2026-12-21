# B. Project header, board, task drawer, New task (simple mode)

Part of the VM-2180 simple-mode density walk. The material is on the seeded demo master (project `shop`, 2 tasks, one
dev run on an offline node, one account limited). Before shots: `../shots/<page>-simple-<w>.webp`. Mockups (the rules in
`../mockups/<page>.json`, run with `node mockup.mjs board task new-task`):

- `../shots/<page>-annotated-<w>.webp`: red marks expert only, amber marks on demand.
- `../shots/<page>-mockup-<w>.webp`: both hidden.

Today, simple mode changes these pages in only a few places:

- the tab list (`visibleTabs`, `ProjectPage.tsx:154-163`);
- Run now without a mode menu (`ProjectPage.tsx:1242-1257`);
- the Lanes view (`boardViews`, `BoardPage.tsx:164`);
- the New task dialog's short form (`TaskForm.tsx:155-159`).

The header lines, the cards and the task drawer are the same as in expert mode. The only visible difference from expert
mode is 4 links: the Workbench, Memory, Automation and Lanes tabs, and the "Lanes: 0 open" line.

Decisions:

- **Keep**: a non-expert needs it to answer the page's question.
- **On demand**: shown when it carries news, or behind All fields / ⋯ / a fold.
- **Expert only**: hidden in simple mode.

Expert mode stays exactly as it is today.

## 1. Project header (shared by every project tab; analysed on the board)

**Main question:** "Is this project working, does it need me, and can I start or stop it?"

Shots: [before 1280](../shots/board-simple-1280.webp) · [annotated 1280](../shots/board-annotated-1280.webp) ·
[mockup 1280](../shots/board-mockup-1280.webp). On a phone the header is the shell's top bar plus the status strip
(`ProjectTopBar.tsx`, `ProjectStatus.tsx:19`). That strip is already short; see the last rows.

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| Name + rename pencil + pin (`ProjectPage.tsx:697-714`, `PinButton` :1008) | `Shop ✎ 📌` | keep | identity; rename and pin are cheap one-icon actions | — |
| State pill (`ProjectPage.tsx:716-727`) | `active` | on demand | "active" is the usual state and adds nothing. Show the pill only when the project is paused, draining, done or archived. The phone bar already does this (`stateText`, :823-831). | "paused", "stopping after current work" for *draining* |
| Cycle pill (`CyclePill` :1382) | `cycle 3 · 2/5` (not on the seed) | expert only | the work cycle is a direct-mode internal | — |
| Meta line (`ProjectPage.tsx:729-741`) | `shop · prio 0 · 0 repos` | expert only | it shows the slug, the scheduling priority number and the repo count, all setup facts. The slug is in the URL; the repos are in Settings. | if kept: drop *prio* ("order among projects") |
| Needs you (`NeedsYouButton`, `ProjectFrame.tsx:163`) | `Needs you 2` | keep | the main "does it need me" answer | — |
| Pause ▾ (`PauseButton` :1140-1210) | Pause now / Pause after cycle | keep, the menu simplified | pausing is a basic control. "after cycle" is jargon. | "Pause now" / "Pause when the current work is done" |
| Run now (`RunNowButton` :1242) | one button, no modes | keep | already simple (VM-1779) | — |
| Scheduler line (`ProjectSchedulerLine`, `ui/scheduler.tsx:190`) | `Running: dev run · node pi5-master unreachable · last seen 2 min ago` | keep, reworded | answers "is it working" and says the machine is offline. In simple mode it needs no run mode. | "Working on SHO-1 · its machine is offline (2 min)" |
| Lane / side-slot fold (`ui/scheduler.tsx:226-262`) | `▸ 2 lanes waiting…` (not on the seed) | expert only | lanes and side slots are hidden concepts in simple mode | — |
| Phase line (`ProjectPhaseLine`, `ui/phase.tsx:53`; mounted `ProjectPage.tsx:806`) | `Dev phase · 35 min of 4 h: more dev work` | expert only | the dev/merge/test phase and its time box are direct-mode internals. The Running line says what happens. | — |
| Review-queue line (`ui/phase.tsx:85`) | `Dev paused: 15 in review, limit 15` | keep, reworded | it tells the owner why nothing new starts | "New work waits: 15 tasks wait for checking" |
| Review-skipped line (`ReviewSkippedLine`) | `Not tested now: VM-… waits for …` | on demand | detail for an expert; Needs you covers blockers | — |
| Limits line (`ProjectPaceLine`, `ui/limitPace.tsx:155`; mounted :943) | `Limits claude-max weekly lasts until ~Tue 16:45 at this pace · codex-pi limited until 16:36` | keep the limited and near-limit items; hide the rest (on demand) | a forecast for a healthy account is noise. "limited until 16:36" explains why work waits. | "Limits" → "Subscription"; "codex-pi: used up until 16:36" |
| Tabs Controller / Board / Runs / Settings (`ProjectTabsNav` :486) | with counts `2`, `1 live` | keep | already trimmed by VM-1779 | "Controller" → keep (named nav entry) |
| Scheduler-off banner (shell) | `Scheduler is off — runs start only manually (Run now).` · Turn on | keep, reworded | it says why nothing starts and has the fix | "Automatic start is off: work starts only with Run now." |
| Phone status strip (`ProjectStatus.tsx:19-60`) | `Scheduler off · pi5-master offline · 1 running · codex-pi limited` | keep | already one line. It should use the same plain words, and phase/review items should be left out as above. | "Auto start off · machine offline · 1 working · Codex used up" |
| **Sidebar per-project mark** (`SidebarProjects.tsx:130`, rendered :530-535) | `dev` / `test` / `idle` / `paused` | expert only (the run mode); keep `paused`/`idle` | run modes are hidden in simple mode, and the green dot already says "a run is active" | simple: "working" / "idle" / "paused", or the dot alone |

## 2. Board (`/projects/shop/board`)

**Main question:** "What is being worked on, what is next, what is done — and how do I add a task?"

Shots: [before 1280](../shots/board-simple-1280.webp) · [before 390](../shots/board-simple-390.webp) ·
[annotated 1280](../shots/board-annotated-1280.webp) · [annotated 390](../shots/board-annotated-390.webp) ·
[mockup 1280](../shots/board-mockup-1280.webp) · [mockup 390](../shots/board-mockup-390.webp).

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| View switch (`Toolbar`, `BoardPage.tsx:710-718`) | Kanban · List · Milestones | keep Kanban, List; Milestones expert only | milestone planning is an expert concept (already folded out of phone views) | — |
| Search (`BoardPage.tsx:720-733`) | `Search key, title, text` | keep | finding a task | "Search tasks" |
| Filters (`FiltersButton` :761) | popover with cycle, stuck, lane filters | keep; trim inside | the panel lists cycles and lanes; simple mode should offer status, priority, label, milestone only | — |
| Count `2 tasks` | — | keep | cheap orientation | — |
| Board settings `Board` (`BoardSettings` :1161) | column set Simple/Classic, density, expand collapsed | expert only | the defaults suit simple mode, and the button's name "Board" duplicates the tab | — |
| `+ Task` | — | keep | the main action | — |
| Column headers + collapse « (`Column` :1518) | `To do 1 «` | keep | the board itself | — |
| Backlog divider + empty `No backlog` (`BoardPage.tsx:1677`) | `NOT READY YET (BACKLOG) 0` / `No backlog` | on demand (only when the backlog has tasks) | an empty group with a 0 count is noise | "Not ready yet" (drop "(backlog)") |
| Card key `SHO-2` (`TaskCard`, `BoardPage.tsx:1888-1890`, :1921-1923) | mono key | keep | how the owner and the agents refer to a task (Needs me, chat). The card stays the link (VM-2156). | — |
| Priority pill `P2` (:1924-1926) | on every card | on demand: show only P0/P1/P3 | P2 is the default; a pill on every card says nothing | P0 "Urgent", P1 "High", P3 "Low" |
| Source tag `owner` (`SourceTag`, :1943) | on every card | expert only | provenance (owner / agent / other project), not what to do | — |
| Live mark (`LiveMark` :2006-2050) | `● node offline · dev run s4q4qc17` | keep, reworded | it shows that work is happening and that something is wrong. The run id stays as the link target, not as text. | "● working · machine offline" (link → run) |
| Cost `$0.96` (`CostMark`, `TaskCost.tsx:40`) | on every card with a cost | on demand (outlier `⚠ $…` stays) | the figure is in the drawer; only a costly task needs attention on the board | — |
| Meta chips: mode, type, `deps N`, `attempt n/m`, lane, run profile (:1893-1911, :1970-1995) | when set (not on the seed) | expert only: mode, attempt, lane, run profile. Keep: type≠feature, labels, attachments, milestone. | run tuning and retry counters are internals | "attempt 2/3" → hide; "deps 2" → "waits for 2" |
| Owner-wait / mode-nowhere notes (`OwnerWaitNote` :2073, `ModeNowhereNote` :2057) | `⏳ answer: …`, `⚠ no node runs design tasks` | keep owner-wait. Mode-nowhere: expert only. | the first is the owner's job; the second is placement | — |

## 3. Task drawer (`/projects/shop/board?task=SHO-1`)

**Main question:** "What is this task, how far is it, and is there something I must do (answer, check, mark done)?"

Shots: [before 1280](../shots/task-simple-1280.webp) · [before 390](../shots/task-simple-390.webp) ·
[annotated 1280](../shots/task-annotated-1280.webp) · [annotated 390](../shots/task-annotated-390.webp) ·
[mockup 1280](../shots/task-mockup-1280.webp) · [mockup 390](../shots/task-mockup-390.webp). The drawer's inner scroll is
not unrolled in the shots; the full text is in `../text/task-simple-1280.txt`.

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| Head: key, status pill, open in window, edit, close (`TaskDrawer.tsx:262-315`) | `SHO-1 in progress ↗ ✎ ✕` | keep | identity and the basic actions | — |
| Title | — | keep | — | — |
| Status actions (`StatusActions` :1474-1498, labels `model.ts:68`) | To review · Mark done · Reopen · Block · Cancel task | keep Mark done and Cancel. To review, Reopen and Block go on demand (⋯ More). | the agents and the checks move tasks through review; the owner marks done or cancels | "Block" → "Put on hold" |
| Phone action bar (`PhoneActionBar` :374) | `Open run` · `To review` · ⋯ | keep, but the primary status action in simple mode is Mark done | "To review" is the agent's move | — |
| Run on it (`StartRunAction`, `StartRun.tsx:566-569`) | `▷ Run on it  dev  running  claude-opus-5-5` | keep the button and the status. The mode pill and the model id are expert only. | the model id and the run mode are expert detail; the run page shows them | "Working on it — open" |
| Pause after this (`PauseAfter`, `TaskDrawer.tsx:1068-1070`) | button | on demand (⋯; the phone already has it there) | a pause point is rare | "Stop after this task" |
| Fields: Priority, Cost, Created (`TaskDrawer.tsx:735-739`, :793, :851) | — | keep | urgency, spend, age | Priority as words (Urgent/High/Normal/Low) |
| Fields: Type, Milestone, Labels, Owner review, Updated (:734, :752-771, :783, :854) | `feature`, `none`, `none`, `no`, `1 min ago` | on demand (show when set / non-default) | defaults ("none", "no", "feature") are noise | Owner review → "Check before done: required" |
| Fields: Size, Source, Mode, Run profile, Model override, Attempts (:740-750, :784-792) | `M`, `owner`, `any`, `none — the usual choice ✎`, `none — the mode's model ✎`, `0 / 3` | expert only | scheduling, provenance and run tuning. A non-expert never sets them (the New task short form already hides them). | Attempts → "tries left" if ever shown |
| Lane, Trust, Paths, Parent, Filed for, Waiting on, Run waits, Pre-merge gate, Not tested (:727-850) | when set | expert only: Lane, Paths, Pre-merge gate. Keep: Trust (untrusted content needs approval), Waiting on, Run waits, Parent. | gate and lane are internals; the waits explain why nothing happens | "Pre-merge gate" → hide; "Run waits" → "Waiting because: …" |
| Description (:862) | — | keep | the task itself | — |
| Acceptance (:873) | `No acceptance criteria.` | keep | what "done" means | "Done when" |
| Verification (:898) | when set | on demand | extra checks for the test run | "Extra checks" |
| Attachments, UI shots (:909-919) | drop zone | keep | the owner pastes screenshots | — |
| Handoff (:922) | `No handoff yet.` | keep, reworded | the agent's report | "Agent's report" |
| Notes (`TaskNotes`) | list + add | keep | the owner's channel to the agent | — |
| Assumptions (:948, `Assumptions` :1219) | 3 with open / OK / auto | keep | agent decisions the owner may overrule | "Agent's assumptions"; pills open → "to confirm", auto → "accepted" |
| Dependencies (:956) | `Depends on nothing.` | on demand (only when set) | an empty section | "Waits for" / "Needed by" |
| Subtasks (:986) | when set | keep | structure the owner sees | — |
| Runs (`RunsAndCommits` :1127) | `dev running claude-opus-5-5 · pi5-master · claude-max 36 min ago` | on demand (fold with the count). The Run on it button links the live run. | model, node, account: expert detail | — |
| Commits (:1172) | `No commits yet.` | expert only | git-level detail; the run page lists commits | — |
| Inbox (`InboxLinks` :1248) | 4 items: 3 agent decisions + 1 approval | on demand (count link to Needs me) | repeats the assumptions and the approval Needs you shows | — |
| Delete task (:1081) | — | keep | basic | — |
| Phone fact chips (`task-facts`, :1011-1034) | `P2 feature owner 0/3 attempts $0.96 any` | keep P2 (as a word, only when not Normal) and cost. `feature` on demand; `owner`, `0/3 attempts`, `any` expert only. | same reasoning as the fields | — |

## 4. New task dialog (board › `+ Task`)

**Main question:** "What should be done?"

Shots: [before 1280](../shots/new-task-simple-1280.webp) · [before 390](../shots/new-task-simple-390.webp) ·
[annotated 1280](../shots/new-task-annotated-1280.webp) · [mockup 390](../shots/new-task-mockup-390.webp). The simple form
is already lean: Title, Description, Acceptance and Priority (`TaskForm.tsx:155-159`, :247-293). The overload comes
after **More fields** (`TaskForm.tsx:478`). It opens the whole expert form (compare
[expert 1280](../shots/new-task-expert-1280.webp)): Mode, Verification, Paths, Max attempts, and Run profile with account,
model, effort and fallback.

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| Title | `What should be done` | keep | — | — |
| Description | — | keep | — | — |
| Acceptance (+ hint "One criterion per line.") | textarea | on demand (fold "Add done-when checks"); optional | title and description are enough to start; the agent writes criteria | "Done when (one per line)" |
| Priority select | `P0 urgent · P1 · P2 · P3` | keep | — | "Urgent · High · Normal · Low" |
| More fields → Type, Size, Milestone, Labels, Depends on, Parent, Start in | expanded form | keep behind More fields | useful now and then | Start in: "Ready to start / Not ready yet" |
| More fields → Mode, Verification, Paths, Owner review, Max attempts, Run profile (account, model, effort, fallback) | expanded form | expert only (Owner review: keep as "Check before done") | run tuning and repo paths are expert concepts | — |
| Cancel / Create task | — | keep | — | — |

## Counts before → after (simple mode, from `metrics-simple.json` → `mockup.mjs` after-counts)

| Page | Width | Buttons | Links | Words |
|---|---|---|---|---|
| board (incl. header + sidebar marks) | 1280 | 16 → 14 | 6 → 6 | 110 → 68 |
| board | 390 | 9 → 9 | 0 → 0 | 57 → 46 |
| task drawer (+ board behind at 1280) | 1280 | 30 → 24 | 18 → 11 | 375 → 255 |
| task drawer | 390 | 18 → 18 | 12 → 8 | 182 → 173 |
| new task | 1280 / 390 | 4 → 4 | 0 → 0 | 20 → 15 |

Each count is taken within the page's main area (or its dialog) at the widths shown. The phone drawer changes little
because its long tail is already folded (VM-1630). The large gain in New task is that **More fields** stops opening the
expert form; the before shot does not show that.

Rule hit counts (last run): board 1280 `[1,1,1,1,3,1,1,1,1,2,8,1]`, 390 `[…,1,1,4,…,1]`; task 1280
`[3,2,1,1,6,5,1,1,1,1]`, 390 `[3,1,2,3]`; new-task `[1]`. No rule hit 0. The `owner` and `P2` rules hit nested spans,
so they count twice.

## Proposed task(s)

### A. Simple mode: a calmer project header and sidebar marks

Files:

- `packages/web/src/pages/ProjectPage.tsx`: `ProjectHeader` :620-960, `PauseButton` :1140, `CyclePill`.
- `packages/web/src/ui/phase.tsx`.
- `packages/web/src/ui/limitPace.tsx`: `PaceSummary`, `paceRows`.
- `packages/web/src/ui/scheduler.tsx`: `ProjectSchedulerLine` wording.
- `packages/web/src/pages/ProjectStatus.tsx`.
- `packages/web/src/shell/SidebarProjects.tsx`: `sidebarView` / meta.
- `e2e/screens-project.spec.ts`, `e2e/screens-shell.spec.ts`.

Acceptance criteria:

1. In simple mode the desktop header does not show these, and the phone status strip leaves out the phase item:
   - the meta line (`slug · prio N · N repos`);
   - the cycle pill;
   - the phase line;
   - the lane/side-slot fold.
2. Simple mode shows the state pill only when the project is not `active`. The Pause menu reads "Pause now" / "Pause
   when the current work is done". The Running line names the task, not the run mode: "Working on SHO-1 · its machine
   is offline".
3. In simple mode the Limits line lists only accounts that are limited or near their limit; with none it is absent.
4. In simple mode the sidebar project rows show `working` / `idle` / `paused`, never a run mode (`dev`, `test`, `ctrl`…).
5. Expert mode is unchanged: same elements and same wording. A component test renders the header in both modes.
6. A vitest component test covers the visibility logic in both modes: a pure `headerParts(project, mode)` helper or
   similar, plus `paceRows` filtered by mode and `sidebarView` by mode.
7. A `test.step` in `e2e/screens-project.spec.ts` at 1280 and 390 checks the header in both modes. Simple mode has no
   `project-phase-line` and no `prio`; expert mode has both. A step in `e2e/screens-shell.spec.ts` checks the sidebar
   marks.

### B. Simple mode: lean board cards and task drawer

Files:

- `packages/web/src/pages/board/BoardPage.tsx`: `Toolbar` :610-750, `TaskCard` :1780-2000, `LiveMark` :2006, backlog
  group :1677.
- `packages/web/src/pages/board/TaskDrawer.tsx`: `DrawerBody` :661-1083, `StatusActions` :1474, `PhoneActionBar`
  :374.
- `packages/web/src/pages/board/StartRun.tsx` :560-570.
- `packages/web/src/pages/board/TaskForm.tsx` :295-480.
- `e2e/screens-board-run.spec.ts`.

Acceptance criteria:

1. Simple-mode board:
   - no Milestones view and no Board settings button;
   - the backlog divider only when the backlog has tasks;
   - cards show no `owner` source tag, no P2 pill (P0/P1/P3 as Urgent/High/Low) and no cost unless it is an outlier;
   - the live mark reads "working" / "machine offline" and still links the run.
2. Simple-mode drawer:
   - status buttons are Mark done and Cancel, with the others under ⋯. The phone bar's primary action is Mark done.
   - "Run on it" shows no mode pill and no model id. Pause after this sits under ⋯.
3. Simple-mode drawer fields and sections:
   - no Size, Source, Mode, Run profile, Model override, Attempts, Lane, Paths or Pre-merge gate;
   - Type, Milestone, Labels and Owner review only when set;
   - no Commits section; Runs and Inbox folded to a count; Dependencies only when set;
   - Handoff titled "Agent's report".
4. Simple-mode New task: **More fields** shows Type, Size, Milestone, Labels, Depends on, Parent, Start in and "Check
   before done". It does not show Mode, Verification, Paths, Max attempts or Run profile. Priority options read Urgent /
   High / Normal / Low.
5. Expert mode is unchanged: board, cards, drawer and New task show today's elements and wording.
6. Vitest component tests:
   - a pure `drawerFields(task, mode)` / `cardMeta(task, mode)` helper decides what is visible, tested in both modes;
   - `TaskForm.test.tsx` covers More fields in both modes.
7. `test.step`s in `e2e/screens-board-run.spec.ts` at 1280 and 390 in both modes:
   - simple: the drawer of SHO-1 has no "Run profile" or "Attempts" and the cards have no `owner`;
   - expert: both are present.

### Possible duplicates (`vibem search`)

- "simple mode project header", "simple mode task drawer fields", "pace line limits project header": no hits.
- "phase line project header": VM-2050, the header lag (done; not about density).
- "board card source tag": VM-354 and VM-424, layout fixes of the tag (done).
- "simple mode": VM-1779 (done; the base), VM-2180 (this research, in progress), VM-1860 (done; a placeholder).
- "Basic settings v2": VM-1758 (ready; Settings › General only, no overlap).

No open task covers these pages.
