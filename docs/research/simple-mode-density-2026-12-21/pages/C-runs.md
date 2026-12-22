# C: Runs list, live run, ended run (simple mode)

Scope: the content below the project header (header: analyst of the project pages). Before shots are simple mode; the
page content is the same in expert mode (only the shell/project navigation differs). Mockup rules:
[`../mockups/runs.json`](../mockups/runs.json), [`../mockups/run-live.json`](../mockups/run-live.json),
[`../mockups/run-ended.json`](../mockups/run-ended.json). In the annotated shots red = expert only and amber = on demand.

Decision key:
- **keep**: a non-expert needs it to answer "what is working on what, is it OK, what did it do".
- **on demand**: behind Details, a fold or a hover.
- **expert only**: hidden in simple mode.

Source paths are under `packages/web/src/`.

Note for whoever re-runs the tools: the shared master's `ui_mode` preference was flipped to expert for a while by
another walk. `mockup.mjs` only sets localStorage, and the server preference wins (`ui/uiMode.ts:35`). Check
`GET /preferences` before you shoot. The shots here were taken back in simple mode.

## Runs list (`/projects/shop/runs`)

**Main question:** which runs worked on what, and did they succeed?

Images:
- Before: [1280](../shots/runs-simple-1280.webp), [390](../shots/runs-simple-390.webp). Expert:
  [1280](../shots/runs-expert-1280.webp).
- Annotated: [1280](../shots/runs-annotated-1280.webp), [390](../shots/runs-annotated-390.webp).
- Mockup: [1280](../shots/runs-mockup-1280.webp), [390](../shots/runs-mockup-390.webp).

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| Work cycle panel (`pages/runs/CycleMetrics.tsx:108`, placed at `RunsPage.tsx:184`) | "run-end merge conflicts 0 %" | expert only | Process metrics about the cycle, not about any run | n/a |
| Models panel (`ModelScorecard.tsx:42`, `RunsPage.tsx:185`) | "no ended work runs" | expert only | Model/effort tuning scorecard | n/a |
| Flaky tests panel (`FlakyTests.tsx:169`, `RunsPage.tsx:186`) | "no flaky tests", quarantine toggle | expert only | A test-infrastructure concern. Flaky tests already reach the owner as `flaky` tasks | n/a |
| Status filter (`RunsPage.tsx:227`, phone `RunsPhoneBar` `:370`) | All/Active/Succeeded/Failed/Stopped | keep | Directly answers "did it succeed" | Active → "Working now" |
| Mode filter (`RunsPage.tsx:236-247`, phone sheet `:212`) | All modes/dev/test/merge/controller/chat | expert only | Internal mode names | n/a |
| Run count "6 runs" (`:249`) | mono | keep | Cheap orientation | n/a |
| Run column: mode pill (`:437`, `ui/kit.tsx:172`) | `dev` / `controller` / `chat` | keep, reworded | The kind of work matters, the token does not | dev → "Build", test → "Check", merge → "Merge in", controller → "Controller", chat → "Chat" |
| Run column: lane badge (`:438`) | `lane A` | expert only | Lanes are hidden in simple mode | n/a |
| Run column: short id `run s4q4qc17` (`:439`) | mono id | keep as the link, de-emphasised | The row link stays (VM-2156). With a task title (below) the id can go to its tooltip | n/a |
| Run column: commit count `3c` (`:441`) | mono | expert only | Git detail. The run view and Details have commits | n/a |
| **Task title** | **missing**: only a count in Tasks | **missing essential** | A run does not say what it worked on. Show the first task (key + title, as a link) and "+N more" | "SHO-1 Checkout: apply VAT per country" |
| Status + "node offline", "finishing", wait chip, OOM, why it failed (`:445-470`) | pills + chevron | keep | Answers "is it OK". "Why it failed" stays a fold | "node offline" → "machine offline" |
| Placement pills `RunPlacePills` (`:468`) | queue/placement pills | on demand (tooltip) | Placement is an expert concept (VM-1779 hides it) | "waiting for a free machine" |
| Node · account (`:473-489`) | `pi5-master` / `● claude-max` | on demand | Where it ran. The run view shows it under Details | "machine", "AI account" |
| Model + effort (`:490-492`) | `claude-sonnet-5-5` / `medium` | expert only | Tuning detail | n/a |
| Started (`:494`) | "14 min ago" | keep | When | n/a |
| Tasks count (`:497`) | `1` / `–` | replace with the task title | A bare count without names | n/a |
| Duration (`:500`) | `20m` | keep | How long | n/a |
| Tokens in / out (`:503`) | `6.0k / 1.2k` | expert only | Provider accounting | n/a |
| Cost (`:506`) | `$0.12` | on demand | Lives in the run view and Usage. For subscription accounts it is only a notional figure | n/a |
| Phone card line 2: model · node · account (`:603-610`) | mono line | on demand | Same as the table columns | n/a |
| Phone card line 3: peak memory, tokens (`:613-616`) | `peak — of 1 GB`, `6.0k in · 1.2k out` | expert only | Resource and accounting details | n/a |
| Phone card line 3: duration, "1 task", cost, commits | mono | keep duration. "1 task" becomes the task title. Cost is on demand | as above | n/a |
| Controller/chat sessions mixed into the list | 5 of 6 rows | on demand (suggestion) | They are conversations, not work. Simple mode could list work runs by default, with a "Show conversations" toggle. They also live under Controller | n/a |

**Counts before → after** (main area, mockup):
- 1280: columns 9 → 5, buttons 22 → 15, links 23 → 11, words 216 → 126.
- 390: buttons 7 → 4, links 18 → 6, words 179 → 59.

## Live run (`/projects/shop/runs/<running dev run>`)

**Main question:** what is the agent doing right now on which task, and is it OK (or do I need to stop it)?

Images:
- Before: [1280](../shots/run-live-simple-1280.webp), [390](../shots/run-live-simple-390.webp).
- Annotated: [1280](../shots/run-live-annotated-1280.webp), [390](../shots/run-live-annotated-390.webp).
- Mockup: [1280](../shots/run-live-mockup-1280.webp), [390](../shots/run-live-mockup-390.webp).

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| Title `run s4q4qc17` (`pages/runs/RunPage.tsx:182`) | mono short id | keep. Better: the task title as heading, the id as a subtitle | The page should say what the run works on | n/a |
| Mode pill (`:185`) | `dev` | keep, reworded | Kind of work | "Build" / "Check" / "Merge in" |
| Lane badge (`:188`, `board/Lanes.tsx:168`) | `lane B` | expert only | Lanes are hidden in simple mode. VM-2178 already noted it | n/a |
| Status, node offline, takeover pills (`:189-191`) | pills | keep | Is it OK | "machine offline" |
| `RunPlacePills` / OOM retry (`:192-194`) | pills | keep the OOM retry as a plain sentence. Placement on demand | Explains a failure | "ran out of memory, retried with more" |
| Terminal link (`:214-223`) | button | expert only | A shell into the run container | n/a |
| Take over (`:229`) | button | expert only | Continues the agent's CLI session yourself | n/a |
| Stop (`:230`) | button | keep | The one action a non-expert needs | n/a |
| Facts: node, account, model · effort (`RunMeta` `:456-462`) | dl row | on demand | Where and with what it runs, for the curious | "machine", "AI account", "AI model" |
| Facts: image, gpu, tokens in/out/cache, peak memory, commits (`:463-491`) | dl row | expert only | Container image, GPU slot and token accounting are engineering detail. The Details tab has all of it | n/a |
| Facts: cost (`:482`) | `$0.96` | on demand | The Details tab and Usage have it | n/a |
| Facts: started · duration (`:492-494`) | "36 min ago · 35m" | keep | When and for how long | n/a |
| Time bar (`TimeBar` `:528-566`) | `35 / 120 min · ends 16:52 · config` | keep the bar and the end time. The limit source `· config` becomes expert only | How long it may still run. "config" is jargon | "stops by 16:52 at the latest" |
| Phone facts fold (`PhoneFacts` `:408`) | `pi5-master · claude-opus-5-5 · 36 / 120 min` | keep the fold. Simple mode summary: minutes only | Node and model are not essential | "36 of 120 min" |
| Node-down text (`:241-245`) | "node … unreachable · last seen …: nothing new arrives…" | keep, shortened | Explains why nothing moves | "The machine running this is offline since 14:50. The agent's progress shows once it is back." |
| Tabs (`:256-279`): Transcript | tab | keep | What it is doing | "Activity" |
| Tabs: Live | tab | expert only | Raw live control view, which duplicates the transcript | n/a |
| Tabs: Log | tab | expert only | System log of the run | n/a |
| Tabs: Artifacts | tab | keep | Screenshots and reports it produced | "Files" |
| Tabs: Details | tab | keep (this is the "on demand" place) | Holds everything moved out above | n/a |
| Transcript chips All/Messages/Problems (`transcript/Transcript.tsx:351`) | chips | keep | Problems answers "is it OK" | n/a |
| Chip Tools, "Expand all tool calls" (`Transcript.tsx:351-356`) | chips | expert only | Tool-call debugging | n/a |
| Stats line `2 msg · 1 tool · 4 in · 73 out · 37k cache · $0.0017` (`Transcript.tsx:278-279, 361`) | mono | expert only | Token accounting. The live/offline dot moves next to the tabs | n/a |
| Session line `session ab830ce3-7e86 · started` (`Transcript.tsx:1083-1088`) | mono | expert only | Raw session id | n/a |
| Per-turn usage line (`Transcript.tsx:1003-1024`, `data-testid=usage-line`) | `usage claude-haiku-5-5 4 in · 73 out · 37k cache · $0.0017` | expert only | Accounting per turn, repeated all through the transcript | n/a |
| Tool rows (Read `/workspace/note.txt`) | rows | keep, collapsed | Shows what it did | n/a |
| "turn finished" pill (`Transcript.tsx:1030`) | pill | keep, reworded | Progress marker | "step done" / "step failed" |
| Steer box + hint (`SteerBox` `:358`, `:311`) | composer, keyboard hint | keep the composer. The keyboard hint is on demand | Lets the owner steer | n/a |
| Read-only banner (`ReadOnlyBanner` `:573-605`) | 4-line text naming the project loop and Take over | keep, shortened. No Take over mention in simple mode | Take over is hidden | "The project runs this automatically. Send a note to steer it." |
| Task card (`RunSide` `:727-748`) | key + title + status | keep. **Missing at < lg**: the aside is `max-lg:hidden` (`:730`), so phones and tablets never see the task on the Transcript tab | Essential: what it works on | n/a |
| Branches card (`RunBranches` `:756`) | "Local commits unknown." | expert only | Git branch and push state | n/a |

**Counts before → after** (main area, mockup):
- 1280: buttons 23 → 18, links 10 → 7, words 236 → 163.
- 390: buttons 16 → 11, links 4 → 3, words 76 → 32.

## Ended run (`/projects/sync-music/runs/<succeeded dev run>`)

**Main question:** what did this run do for which task, and did it succeed?

Images:
- Before: [1280](../shots/run-ended-simple-1280.webp), [390](../shots/run-ended-simple-390.webp).
- Annotated: [1280](../shots/run-ended-annotated-1280.webp), [390](../shots/run-ended-annotated-390.webp).
- Mockup: [1280](../shots/run-ended-mockup-1280.webp), [390](../shots/run-ended-mockup-390.webp).

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| Title, mode pill, status | `run tsj93ea7` `dev` `succeeded` | keep (rename the mode as above, task title as heading) | Did it succeed | "Build · done" |
| Lane badge (`RunPage.tsx:188`) | `lane B` with a glossary hint | expert only | Lanes are hidden in simple mode | n/a |
| Facts node / account / model · effort (`:456-462`) | dl | on demand | Same as the live run | n/a |
| Facts tokens, peak memory (`:474-491`) | `in 25k · out 5.0k · cache 75k`, `— of 3 GB` | expert only | Accounting and resources ("— of 3 GB" is noise even for experts when unmeasured) | n/a |
| Facts cost | `$0.50` | on demand | Details / Usage | n/a |
| Facts started · duration, ended | "2 h ago · 20m", "1 h ago" | keep | When | n/a |
| Tabs Log | tab | expert only | System log | n/a |
| Tabs Transcript / Artifacts / Details | tabs | keep | What it did, what it made, everything else | Transcript → "Activity" |
| Empty transcript "This run has no transcript." | text | keep | Honest empty state | n/a |
| Summary of the outcome (`SummaryRow` `:641`) | not shown for this seed run | **essential when present**: put it first | "What did it do" in one line | n/a |
| Task card (`RunSide`) | `SM-5 Device: battery-aware… review` | keep. **Missing on phones** (`max-lg:hidden`) | What it worked on | status `review` → "waiting for review" |
| Branches card | "No branch yet." | expert only | Git detail | n/a |

**Counts before → after** (main area, mockup):
- 1280: buttons 10 → 8, links 9 → 7, words 83 → 50.
- 390: buttons 6 → 4, links 3 → 3, words 21 → 18.

## Proposed task(s)

### 1. Runs list in simple mode: say what each run worked on, hide analytics and accounting columns

Files:
- `packages/web/src/pages/runs/RunsPage.tsx`
- `packages/web/src/pages/runs/model.ts`, for a `runListColumns(mode)` helper or similar
- `packages/web/src/ui/kit.tsx` (`ModePill` label)
- a new `RunsPage.test.tsx`
- `e2e/screens-board-run.spec.ts`

Acceptance criteria:
1. In simple mode the Runs tab shows no Work cycle, Models or Flaky tests panel and no mode filter. The desktop
   table has the columns Run (with the first task's key and title as a link, "+N more"), Status, Started and
   Duration. Node · account and cost show on hover or in the run view. Model, effort, tokens, the lane badge and the
   commit count are not shown.
2. The phone cards in simple mode show the mode pill, status, started time, duration and the task title. They show no
   model · node · account line, no peak memory and no tokens.
3. Both modes show the task title for runs with tasks. It is resolved through the existing task names, with no extra
   request per row.
4. Mode pills read in plain words in simple mode (dev → Build, test → Check, merge → Merge in). The URL filter
   values are unchanged.
5. Expert mode is unchanged apart from the task title: every column, panel and filter as today.
6. A vitest component test covers the column and panel visibility per mode (`useSimple` mocked).
7. A `test.step` in `e2e/screens-board-run.spec.ts` runs at 1280 and 390 in simple mode (panels and token columns
   absent, task title present) and in expert mode (unchanged).

### 2. Run view in simple mode: essentials first, engineering detail behind Details

Files:
- `packages/web/src/pages/runs/RunPage.tsx` (`RunMeta`, `TimeBar`, header actions, tabs, `RunSide`,
  `ReadOnlyBanner`)
- `packages/web/src/transcript/Transcript.tsx` (stats line, session and usage lines, Tools chip, Expand all)
- `packages/web/src/pages/board/Lanes.tsx` (`LaneBadge` caller)
- `RunPage.test.tsx` and `Transcript.test.tsx`
- `e2e/screens-board-run.spec.ts`

Acceptance criteria:
1. In simple mode the header shows the task title, a plain mode word, the status pills and Stop. It shows no lane
   badge, no Terminal and no Take over. The read-only banner does not mention Take over.
2. Simple-mode facts show started/duration/ended and the time bar without its limit source. Node, account, model and
   cost sit behind one "More" fold or the Details tab. Image, gpu, tokens and peak memory show only in Details.
3. In simple mode the transcript hides the Tools chip, "Expand all tool calls", the msg/tools/tokens stats line, the
   `session …` line and the per-turn `usage …` lines. The tabs are Transcript, Artifacts and Details (no Live, no
   Log). The Branches card is hidden.
4. Below the `lg` breakpoint the task (key, title, status) shows above the transcript in both modes. Today the Task
   card is `max-lg:hidden`, so phones never see it.
5. Expert mode is unchanged (apart from criterion 4).
6. A vitest component test checks which facts, tabs and transcript lines render per mode.
7. A `test.step` in `e2e/screens-board-run.spec.ts` runs on a live and on an ended run, at 1280 and 390 in both
   modes.

## Possible duplicates

Results of `vibem search`:
- "run list task title": no task. Run hits only (VM-2064, VM-434). Not duplicates.
- "lane badge run view": VM-2178 (succeeded run, the research that noted the lane badge; no fix task found). VM-424,
  VM-397 and VM-1598 are done and about other things.
- "runs page simple mode": VM-1779 (done, the mode itself) and VM-2180 (this research).
- "hide tokens simple mode" and "lane badge simple mode": only VM-2180.
- "run view phone task card": no matching task. VM-1598 (done) is the phone UX analysis that folded the facts but
  left the task card desktop-only.

No duplicate was found. None of the fix tasks VM-2182..2196 that VM-2178 filed covers the lane badge or the runs pages.
