# VM-928 — Inbox rework (design proposal)

Owner request 2026-12-06: the inbox takes too many clicks, has no grouping and answers take several steps. This
design covers milestone **M21 Inbox usability**: VM-929 (grouping, filters), VM-930 (one-click answers), VM-931
(reason dialog), VM-932 (discuss panel), VM-933 (bulk), VM-934 (stale items), VM-935 (phone), and how VM-927
(one question per card, question groups) shows up. This task changes no product code.

## Intent
- **Answer from the list.** The two-pane list + detail goes away. Every card carries its own answer controls:
  option buttons, Approve / Reject…, Done / Failed…, Got it, OK / Change…. **One click answers.** There is no
  confirm step and no separate Answer button. A ~5 s **Undo** toast follows each answer. Context opens in place
  ("Show context", `o`). Discussion opens in a side panel. Nothing needs a detail page.
- **Grouped right away.** Project → task → cards. Items without a task go to a **Not tied to a task** group inside
  their project. Global items (nodes, platform health, the digest) go to a **Platform** group. Every group head
  shows counts ("9 need you · 14 FYI") and badges for urgent, blocked and "auto-answer in 38 min". Groups collapse.
  A group with something urgent always opens.
- **Most urgent first.** A card ranks by: urgent → blocking → soonest auto-answer → oldest. A task group ranks by
  its best card, and a project group by its best task group. Inside a task group, the cards that need you come
  first and the FYI items follow, rolled into one **FYI bundle** row ("3 agent decisions · confirm themselves in
  1 d 20 h · Show · OK all 3"). Sort options: *Most urgent first* (default), *Oldest first*, *Newest first*.
- **Needs me vs FYI.** A `Segmented` control with All / Needs me / FYI, plus type chips with counts.
  - Needs me: question, decision, approval, owner check, proposal, blocked, limit, and controller requests (a
    `question`).
  - FYI: agent decisions (`assumption`), health, node, updates and the digest.

  Filters and sort live in the URL (`?view=fyi&type=assumption&project=shop`).
- **The recommended option is obvious.** It has an accent border and tint, its key box is filled, and it carries a
  ★ RECOMMENDED badge. The foot line names the default and when it applies ("default A · auto-answers in 38 min",
  yellow and bold under an hour). When the recommendation differs from the default, the star follows the
  recommendation and the default option gets a small "default" badge (artboard 03).
- **Negative answers need a reason.** Decline, Reject, Failed, Change, Request changes and Discard always open the
  **ReasonDialog** (a bottom sheet on phones). The reason is required, at least 20 characters. The dialog offers
  quick-reason chips and, for owner checks and design reviews, screenshots. A "Where it goes" box says who reads
  the reason: the thread, the waiting run (as a steer note, or the exit code of `approve-request`), and the task
  note. The trailing "…" on a button marks every action that opens a dialog.
- **Discuss without leaving.** The speech-bubble button on each card (`c`) opens a 400 px **DiscussPanel** beside
  the list. On phones it is a full-screen sheet. The card is pinned at the top of the panel, and the item is sent to
  the project controller (the global controller for Platform items) through `POST /inbox/:id/discuss`. The
  controller's **Suggested answer** shows two ways: as a block in the panel (*Apply A with the note* / *Ignore*),
  and as a strip on the card itself ("Shop controller suggests A · Apply A"). Applying it is the owner's answer.
- **Bulk when it is safe.**
  - Checkboxes appear on cards, bundles and group heads. *Select* turns on selection mode; `x` and Shift+click also
    select.
  - A **Select ▾** menu picks all visible, all FYI, everything with a recommended option, stale items, or one type.
  - The sticky **BulkBar** names what is selected per type. Each action shows how many items it applies to:
    *Accept recommended · 10*, *Acknowledge · 9*, *Resolve…*, *Discuss together*.
  - Before applying, a confirmation lists the counts per type and what happens to each. Gated approvals and owner
    checks are **never** accepted in bulk; they show as "skipped" with a link to dismiss them with a reason.
  - Results come back per item ("10 answered, 1 not · Retry").
- **Phone first-class.** Cards stack and option buttons are 44 px, full width. Two-way actions (Approve / Reject…,
  Done / Failed…, Got it / Mute) sit side by side.
  - Swipe right = the recommended option, or OK / Got it.
  - Swipe left = the negative option, which opens the reason sheet.
  - Long press = selection mode, with an action bar in place of the tab bar.
  - Gated approvals and owner checks are never approved by a swipe: a right swipe only opens the card (artboard 11,
    frame 7).
- **Keyboard on desktop.** `j`/`k` move the focus ring between cards. `1`–`9` pick an option, `r` takes the
  recommended one, `d` declines…, `a` approves / Done / Got it, `e` acknowledges, `x` selects, `c` discusses and
  `u` undoes. `?` shows all shortcuts. A slim hint bar can sit under the list. On a focused card, the option keys
  are shown as numbers.

## Artboards
Each file is standalone HTML: CSS inlined, system fonts, no script, no network. **One file = four artboards**:
1280 and 390 px, each in dark and light. The theme follows `prefers-color-scheme`, as the app does without a user
setting, so open the file in a browser set to light, or emulate it, to see the light theme. `build.py` writes every
artboard (`python3 docs/design/proposals/VM-928/build.py`) from `kit.css` (product tokens of both themes, the
VM-877/VM-248 kit) and `inbox.css` (this design's components).

The screenshots are full-page, so things that are fixed in the app are drawn at the end of the page instead: toasts,
the bulk bar, the phone tab bar, overlays. Artboards 11 and 12 are phone-only gestures: they show a sheet of
phone frames at both widths.

| File | Screen · state |
|---|---|
| `01-list-grouped.html` | The inbox, filled: header counts + stale pill, toolbar, Shop group with tasks SH-214 (urgent blocking question with recommended = default and auto-answer soon, a decision, an FYI bundle), SH-220 (deploy approval), SH-198 (owner check), SH-231 (an answered-in-place row with Undo, a bundle), *Not tied to a task* (controller request, health). A project with a long Cyrillic name and a long task title. Collapsed Sync Music and TCL TV cleanup. *Platform* with node update, disk health, morning digest. Undo toast |
| `02-filters-fyi-stale.html` | FYI view + "Agent decisions" type + Shop project. The filter line with removable tags and the URL. Individual agent-decision cards (OK / Change…). A collapsed task group. A done task's **stale** items (dashed, "resolves itself at 18:00"). The project head's *OK all 10* and *Resolve 2 stale* |
| `03-cards-questions.html` | Question and decision cards: recommended = default; recommended ≠ default; option hints; many options without a default (+2 more, Answer in words…). A **question group** (VM-927, 1 of 3 answered, *Accept 2 recommended*). A controller suggestion strip. Add note open. Sending. Error (answered elsewhere). Answered-in-place rows (you, controller, auto). Long Cyrillic text |
| `04-cards-approvals-checks.html` | Approval of a gated action (what happens, evidence, asked by). Design review (Approve / Request changes…). Owner review of a verified task. Package request. Owner check with all steps and "already verified by". Proposal (Approve & create / Adjust / Discard…). Blocked with an inline free-text answer. Controller request (Done / Declined…). Limit (Switch account / Wait) |
| `05-cards-fyi.html` | Agent decision. FYI bundle, closed and open. Health with the Mute menu. Health recovered / muted. Node update. Updates applied. Morning digest (Mark read / Show the 4 items). A stale question (Resolve / Answer anyway) |
| `06-dialog-failed.html` | The ReasonDialog over the list: owner check **Failed**, filled, with two screenshots and "Where it goes" (thread, waiting run, task back to ready) |
| `07-dialog-reason-states.html` | ReasonDialog states. Empty (send disabled, quick reasons): decline a controller request. Too short (error): reject a deploy. Change an agent decision (creates a Revisit task). Request changes on a design, with screenshots |
| `08-discuss-panel.html` | The list with the DiscussPanel. The card being discussed has the focus ring and the suggestion strip. The panel: controller pill, pinned card, thread, Suggested answer (Apply A with the note / Ignore), typing state, `Composer`. Phone: the panel as a full-screen sheet |
| `09-bulk-select.html` | Selection mode: the selection bar ("12 selected in Shop · 4 groups"), checked cards, bundles and group heads (mixed state), the **Select ▾** menu, and the BulkBar with per-action counts |
| `10-bulk-confirm.html` | The confirmation: "Apply 'Accept recommended' to 11 of 12 items?" per type, with the options it will pick, the owner check skipped. Result toasts: all answered with Undo; partial failure with Retry |
| `11-phone-swipe.html` | Phone frames: at rest; swipe right not yet armed; armed (recommended answer / OK); answered row + snackbar Undo; swipe left armed (Decline…); the reason sheet; gated items (right swipe only opens) |
| `12-phone-select-sheets.html` | Phone frames: long press starts selection; several selected with the action bar in place of the tab bar; the Select sheet; the confirmation sheet; Discuss as a full-screen sheet; opened from a notification (group open, card expanded and ringed) |
| `13-keyboard.html` | The focused card with number keys on its options and a key hint line; the hint bar under the list; the **Inbox keyboard shortcuts** dialog (Move / Answer / Select and filter) |
| `14-states.html` | Loading (skeleton groups). Error with Retry. Live connection lost. "3 new items · show" (nothing moves under the cursor). The Answered / Expired views. Empty states: nothing needs you, inbox zero, filters match nothing. A deep link opening a card, with a lifted filter |

Screenshots of all of them (1280/390 × dark/light, 56 PNGs) are attached to VM-928 as artifacts.

## Responsive notes (390 px)
- No sidebar; the bottom tab bar carries the Inbox badge. The header wraps (counts, then the stale pill). The
  Segmented spans the width with three even options. Type chips scroll in their own row (`nowrap`, no page
  scroll). The project and sort selects share one row.
- Group heads are 48 px. Counts move under the project name, and group-level buttons are hidden. Task titles clamp
  to two lines.
- Cards: radius 12, the type pill and the card actions on one line, the title (14 px) on the next.
  - Option buttons are 44 px and full width, with the ★ badge at the right end.
  - Two-way actions share one row.
  - "Add note" is centred under the buttons.
- Selection mode shows 20 px checkboxes. The selection bar replaces the top bar, and the action bar replaces the tab
  bar.
- The reason dialog, Select menu and bulk confirmation become bottom sheets. Discuss becomes a full-screen sheet
  with Back.
- No artboard scrolls horizontally at 390 (checked with Playwright: `scrollWidth` = viewport width on every file
  and theme).

## Components
**Reused:** shell (sidebar, top bar, bottom tab bar), `Segmented`, `Chip`, `Pill`, `Tag`, `Button` (primary /
secondary / danger / icon), `Card`, `Dialog`, `Composer`, `TranscriptMessage`, `DayDivider` rules for times,
`OwnerCheckCard` steps (in the card), the `HealthItem` mute choices, `StatusPill`, skeleton rows, the notices
(red error, yellow warning). Tokens only from DESIGN.md §2. No new colours, no purple.

**New (names for the implementation):**
- `InboxHeader`: counts (need you in accent, FYI, urgent in red), `StalePill` (dashed, count + Clear, VM-934),
  Select, Shortcuts.
- `InboxToolbar`: All / Needs me / FYI `Segmented` with counts, project select, sort select, status select (Open /
  Answered / Expired), type chips. The chip row shows the types of the current view; "All" shows both sets with a
  divider.
- `ProjectGroup`: s2 head with chevron, checkbox, status dot (Platform: server icon), name (truncated), counts,
  `UrgencyBadge`s, and *OK all n FYI*.
- `TaskGroup`: head with chevron, checkbox, key (mono), title, `StatusPill`, item count and oldest age. The
  no-task variant shows *Not tied to a task* in italics.
- `InboxCard` (v2, replaces the list row + detail pane): checkbox, type pill (+ gate tag / blocking pill), title,
  age, Discuss and ⋮ (snooze, resolve, open task, copy link, Take this check), clamped context with "Show context",
  answer controls, foot (run link, `AutoAnswerHint`, notes). Variants:
  - urgent: 3 px red left edge;
  - FYI;
  - stale: dashed;
  - focus: accent ring;
  - selected: accent border + tint;
  - answered: the `AnsweredRow`.
- `OptionButton`: key box (letter, or the number while focused on desktop), label, optional hint line. The
  recommended state uses the accent border, tint, filled key and ★ RECOMMENDED. Other states: default badge,
  positive (check key), negative (x key + "…"), sending (spinner, siblings disabled), picked.
- `AutoAnswerHint`: clock + "default A · auto-answers in 38 min"; yellow and bold under 1 h.
- `FyiBundle`: the FYI items of one task in one row, with Show / Hide and *OK all n*.
- `QuestionGroup` (VM-927): head with topic, count, run, `QuestionProgress` dashes, *Accept n recommended*, Discuss
  the group; one card per question inside.
- `AnsweredRow`: check, "Answered **A · label**" · by whom · Undo. It stays in place until the undo window ends,
  then fades. Auto answers offer *Change answer*.
- `UndoToast`: bottom left, above the tab bar on phones; text, Undo, a 3 px accent progress bar. The red variant is
  for failures and offers Retry.
- `SuggestionStrip` (on a card) and `SuggestedAnswer` (in the panel): the controller's proposed answer with Apply /
  Ignore.
- `ReasonDialog` / `ReasonSheet`: title "<Action>: <item>", quoted item, required textarea with a counter and a
  20-character minimum, `QuickReasons` chips, `AttachDrop` (owner checks, design reviews), "Where it goes", and a
  danger-filled send for Reject / Failed (accent for the others). Ctrl+Enter sends.
- `DiscussPanel`: 400 px sticky column on desktop, full-screen sheet on phones: header (controller pill, open in
  the controller tab, close), scope line, `PinnedCard`, thread, `SuggestedAnswer`, typing state, `Composer`.
- `SelectionBar`, `SelectMenu`, `BulkBar`, `BulkConfirmDialog` with `BulkSummary` (type × count × outcome; skipped
  rows on s2).
- `SwipeRow`: the under-layer labels.
  - right: green tint, and solid green when armed;
  - left: red tint, and solid red when armed;
  - neutral "Open": s3.

  It arms at 40 % of the width.
- `PhoneSelectionBar` / `PhoneActionBar`, `BottomSheet` (grab handle, s1, radius 14 top).
- `ShortcutHelp` dialog and `KeyHintBar`.
- `NewItemsPill` ("3 new items · show").

## Behaviour notes for the implementation
- **What each control sends.** Option buttons → `POST /inbox/:id/answer {option, text?}`. Approve / Done → the
  `approve` / `done` option. Got it → `POST /inbox/:id/acknowledge`. OK on an agent decision → option `ok`. Mark
  read → option `read`. Resolve → `POST /inbox/:id/resolve`. Negative buttons send their option (`reject`,
  `failed`, `declined`, `change`, `changes`) with the dialog's text. Node items keep their own options (Update all)
  + Resolve (VM-488).
- **Undo.** The proposal: the client holds an answer for the undo window (5 s; 10 s for bulk) and sends it
  afterwards. The run therefore gets it a few seconds later. On page hide the client flushes with `sendBeacon`. No
  server-side "un-answer" is needed, and runs never see an answer that is taken back. *(Open question 3.)*
- **Recommended vs default.** `default_option` exists today. The recommendation needs its own field
  (`recommended_option`, nullable; VM-927 asks agents for a recommendation). When it is null the default is drawn as
  recommended. Bulk *Accept recommended* uses the recommendation, else the default. Items with neither are not
  selectable for it.
- **Grouping data.** VM-929's API returns each item with `project {id, slug, name}` and `tasks [{key, title,
  status}]`. An item linked to several tasks shows under its first task with a "+1 task" tag (not drawn). Question
  groups use the VM-927 `group` id. Counts in heads, chips and the nav badge count **questions, not cards**.
- **Live updates** follow DESIGN §3: new items never reorder the list under the pointer or the focus. They wait
  behind the `NewItemsPill`. An answered card stays as an `AnsweredRow` until the undo window ends. Items another
  actor answers turn into an `AnsweredRow` "by controller:shop" without Undo.
- **Deep links** (`/inbox?item=<id>`, notifications, digests, board "Waiting for you" notes): open the project and
  task groups, expand the card, give it the focus ring once, and scroll it into view. A filter that would hide it is
  lifted, with a note and *Restore filter*.
- **Stale** (VM-934): a dashed card with a gray "stale" pill and the reason ("SH-205 is done"; "run ended without
  the answer"). The header `StalePill` clears all of them; a project head offers *Resolve n stale*. With
  `inbox.stale = auto` the card says when it resolves itself.
- **Keyboard** works only when no text field has focus. Gated approvals and owner checks need `a` twice within 2 s
  (or a click), because there is no confirm dialog for them. The `ShortcutHelp` dialog lists every binding. A
  setting can turn shortcuts off (not drawn).
- **Bulk exclusions** (VM-933): gated approvals (`gate` set) and owner checks are never accepted or approved in bulk.
  *Resolve…* on them asks for one reason for all of them (ReasonDialog with a count). Proposals and blocked items
  are skipped by *Accept recommended*.
- **Old detail pane.** Its content moves into the card: context (expanded), owner-check steps with the
  ticks-in-this-browser checklist (expanded card), the thread (a "Thread · 3" link that expands under the card, not
  drawn), Snooze in ⋮, and Take this check in ⋮ while danger mode is on. Re-login and secret items (`account_id`,
  `has_owner_value`) keep their buttons (Re-login, Show the line) as card actions.

## What changes in the implementation tasks (after approval)
| Task | Adjust to this design |
|---|---|
| VM-929 | Project → task → card grouping with *Not tied to a task* and *Platform*; FYI bundles; urgency order and the three sorts; type chips per view; group open/closed memory; `NewItemsPill`; deep-link behaviour with the lifted filter |
| VM-930 | `OptionButton` states (★ recommended, default badge, sending, error); `AutoAnswerHint`; `AnsweredRow` + `UndoToast` (delayed send, open question 3); "Add note" opens an inline note that goes with the next click; keyboard `1`–`9`, `r`, `a` (twice for gated items), `u`; a `recommended_option` field if the owner agrees (open question 4) |
| VM-931 | One `ReasonDialog` for Decline / Reject / Failed / Change / Request changes / Discard: 20-character minimum, quick reasons, screenshots for owner checks and design reviews, "Where it goes" box; a bottom sheet on phones |
| VM-932 | `DiscussPanel` beside the list (sheet on phones), pinned card, `SuggestedAnswer` + `SuggestionStrip`; needs a structured suggestion from the controller (`{option, text}` on the item, e.g. `POST /inbox/:id/suggest`) |
| VM-933 | Selection mode, `SelectMenu` (incl. "with a recommended option", stale, by type), `BulkBar` counts per action, `BulkConfirmDialog` with skipped rows, per-item results toast with Retry, 10 s undo |
| VM-934 | `StalePill` in the header, stale card look and reason line, *Resolve n stale* per project |
| VM-935 | Swipe right = recommended / OK / Got it, left = reason sheet, gated items only open; long press = selection with the phone action bar; sheets; notification taps as in 12 frame 6 |
| VM-927 | `QuestionGroup` look (progress, *Accept n recommended*, discuss the group) |
| New, small | Keyboard shortcuts (could join VM-930); an `inbox.shortcuts` user setting (optional) |

## Open questions for the owner
1. **Default view: All or Needs me?** I drew *All* as the default: the FYI items are rolled into one bundle row per
   task, so they cost one line and one click (*OK all 3*). *Needs me* would hide health and agent decisions until
   you switch views. Default: All.
2. **Swipe right on gated approvals and owner checks.** Drawn: it only opens the card; Approve / Done stays a tap.
   The other option is to let a swipe approve them too. Default: open only.
3. **Undo = delayed send.** The answer reaches the run about 5 s later. In exchange, no server-side revert is needed
   and no run ever acts on an answer that is taken back. Default: delayed send.
4. **A separate "recommended" field.** Show the controller's or run's recommendation apart from the auto-answer
   default (artboard 03, second card). Default: yes, `recommended_option`; it falls back to the default when empty.
5. **Health = FYI?** Health items need a look but rarely an answer (Got it / Mute), so they count as FYI. Default:
   FYI, but an urgent health item also gets the red "urgent" badge on its project group.
6. **Reason minimum of 20 characters.** Is that right, or should a short reason ("not now") be enough? Default: 20.
