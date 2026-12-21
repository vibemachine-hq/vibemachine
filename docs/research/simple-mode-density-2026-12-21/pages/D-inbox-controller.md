# D: Needs me, Inbox, inbox item, Controller, project Controller tab (simple mode)

Part of VM-2180. The material comes from a seeded throwaway master. Before shots are in `../shots/<page>-simple-<w>.webp`. Each
mockup has two outputs:

- `../shots/<page>-annotated-<w>.webp`: red = expert only, amber = on demand.
- `../shots/<page>-mockup-<w>.webp`: both hidden.

The rules are in `../mockups/<page>.json`. Expert mode is not touched by anything below.

**How Needs me and the Inbox relate in simple mode.** The simple navigation has no Inbox entry (`Shell.tsx`). A
non-expert reaches the Inbox only through these routes:

- the *Open ↗* / *Open in Inbox* links of a Needs me card;
- the health pill;
- a deep link.

So in simple mode:

- **Needs me is the answering page.**
- **The Inbox is mostly the detail view of one item** (`/inbox?item=…`), plus the FYI items: reports, digest and updates.
  Needs me never shows FYI items, so they are not reachable from simple navigation at all.

The two pages answer the same open items with the same `CardAnswers` (`pages/inbox/CardAnswers.tsx`). The overlap is
intended, but each page must not repeat itself inside its own cards. The proposed task keeps both pages and trims both.
An open question for the owner: should simple mode also surface FYI items somewhere, such as a "Reports and updates"
line on Needs me? The task below does not decide that.

## Needs me (`/needs-me`)

**Main question:** what do I have to answer or approve right now, and what does each one hold up?

The page is already lean. Its density problem is repetition inside a card.

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| Summary line | "6 owner actions across projects · most blocking first" (`NeedsMePage.tsx:86`) | keep | Short orientation | "6 things need you · most urgent first" |
| Accept all recommended (n) | `NeedsMePage.tsx:122-133` | keep | One-click path for the safe kinds | – |
| Project select + group chips (All / Questions / Approvals & checks / Health) | `NeedsMePage.tsx:145-175` | keep | Few, all non-zero | – |
| Kind pill + blocking / urgent pills | `NeedsMePage.tsx:221-223` | keep | Tells what kind of answer is expected | "Assumption" → "Agent's choice", "Limit" → "Usage limit" |
| Project link / "Global" · time ago · Open ↗ | `NeedsMePage.tsx:224-243` | keep | Entity link, where it belongs | "Global" → "VibeMachine" |
| Title | `:247` | keep | The question itself | – |
| "Blocks SHO-1 … (in progress)" on task items | `:249-268` | keep | Says why it matters; it is a task link | "Holds up" |
| "Blocks node pi5-master" on health items | same | expert only | Repeats the title ("Node pi5-master is offline") | – |
| "Recommended X" line | `:269-276` | expert only | Repeats the ★ RECOMMENDED mark on the option button below | – |
| Show details | `:302-310` | keep | Already on demand | – |
| Option buttons, Approve / Reject…, OK / Change…, Add note | `CardAnswers.tsx` | keep | The answer itself | – |
| "Approvals never auto-answer" | `AutoAnswerHint`, `CardAnswers.tsx:33-50` | on demand | Same rule on every approval; a tooltip on the clock | – |
| "No default · waits for you" | same | on demand | Says nothing will happen on its own | "Waits for you" |
| "confirms itself in 1 d 22 h" | same, `InboxPage.tsx:269` | keep | A real deadline | "OK'd automatically in 1 d 22 h" |
| `gate deploy` | `CardAnswers.tsx:405-410` | expert only | Pipeline concept; pipelines are hidden in simple mode | – |
| Got it | `NeedsMePage.tsx:325-327` | keep | Acknowledges a health item | – |
| Open in Inbox (health) | `:328` | expert only | Second link to the same place; the card head has Open ↗ | – |

**Counts (simple → mockup):**

| Width | Buttons | Links | Words |
|---|---|---|---|
| 1280 | 26 → 24 | 13 → 12 | 255 → 229 |
| 390 | 26 → 24 | 13 → 12 | 256 → 229 |

**Images:**

- Before: [1280](../shots/needs-me-simple-1280.webp), [390](../shots/needs-me-simple-390.webp)
- Annotated: [1280](../shots/needs-me-annotated-1280.webp), [390](../shots/needs-me-annotated-390.webp)
- Mockup: [1280](../shots/needs-me-mockup-1280.webp), [390](../shots/needs-me-mockup-390.webp)

## Inbox (`/inbox`)

**Main question:** what is waiting for me, and what is just for my information?

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| Header counts "3 to answer 8 FYI 3 urgent" (1280) | `InboxPage.tsx:1124-1150` | expert only | The All / To answer / FYI control right below shows the same counts | – |
| Select (bulk mode) | `:1153-1159` | expert only | Power-user workflow (keyboard `x`) | – |
| Show: All / To answer / FYI | `:1206-1215` | keep | The split a non-expert needs | "FYI" → "For your information" in its tooltip |
| Project select | `:1218` | keep | Many projects | – |
| Sort select (Most urgent first…) | `:1219` | on demand | The default order is right; put it in a Filter button, as phones already do (`:1180-1200`) | – |
| Status select (Open / Answered / Archive) | `:1220` | on demand | History, behind the Filter button | "Open / Done / Archive" |
| 14 type chips (Questions … Notices, mostly 0) | `INBOX_TYPE_CHIPS` `:124-139`, chips `:1088-1110`, row `:1223-1229` | expert only | 14 internal categories; on phones they already live in the Filter sheet | – |
| Project group head: name, "1 to answer 1 FYI", "1 urgent", OK all n FYI, ↗ | `InboxGroups.tsx` | keep | Grouping plus a one-click clear of FYI | "OK all 1 FYI" → "Mark 1 as read" |
| Task group head: key + title + status | `InboxGroups.tsx:240-330` | keep | A task link; why the items exist | – |
| "1 item · oldest 1 min" | `InboxGroups.tsx:272`, `:326` (`task-counts`) | expert only | Queue statistics | – |
| "Not tied to a task / project" heading | `InboxGroups.tsx:266-268`, `:320` | expert only (1280) | Says nothing; the cards stay under their project. On phones it is part of the project line already | – |
| Type pill (question, approval, agent decision, weekly report, system health…) | `InboxPage.tsx:1791` | keep | What kind of answer is expected | "agent decision" → "agent's choice", "system health" → "problem" |
| urgent / blocking pill | `:1793` | keep | Priority | – |
| "low" pill | `:1794` | expert only | Only urgent / blocking matter to a non-expert | – |
| Discuss (speech-bubble icon) | `:1965-1980` | keep | Ask the controller about the card | – |
| Option line "Read [default]" on reports and digest | `:1995-2009` | expert only | The default option of an FYI card is internal; the card opens on click | – |
| `default` badge | `:2005`, `:2178` | expert only | ★ RECOMMENDED says the same to the owner | "suggested" if kept |
| "Approvals never auto-answer", "No default · waits for you" | `CardAnswers.tsx:33-50` | on demand | Rule text, the same on every card of its kind | – |
| "confirms itself in 1 d 22 h" | `InboxPage.tsx:269` | keep | A deadline | "OK'd automatically in 1 d 22 h" |
| `gate deploy` | `CardAnswers.tsx:405-410` | expert only | Pipeline gate name | – |
| Digest reference chips (title + "still open" / "expired ok (OK) · auto") | `RefChips`, `InboxPage.tsx:2050-2075` | on demand | Nine chips; open the digest to see them | "expired ok · auto" → "OK'd automatically" |
| Got it / Update all / OK / Change… / Approve / Reject… | – | keep | The actions | – |

**Counts (simple → mockup):**

| Width | Buttons | Links | Words |
|---|---|---|---|
| 1280 | 69 → 49 | 3 → 3 | 556 → 321 |
| 390 | 46 → 46 | 0 → 0 | 482 → 319 |

On phones the chips and selects already sit in the Filter sheet, so only words drop there.

**Images:**

- Before: [1280](../shots/inbox-simple-1280.webp), [390](../shots/inbox-simple-390.webp)
- Annotated: [1280](../shots/inbox-annotated-1280.webp), [390](../shots/inbox-annotated-390.webp)
- Mockup: [1280](../shots/inbox-mockup-1280.webp), [390](../shots/inbox-mockup-390.webp)

## Inbox item, answer flow (`/inbox?item=<question>`)

**Main question:** what is being asked, why, and which answer do I pick?

This is the main simple-mode entry into the Inbox: Needs me's Open ↗ lands here. The list rules above apply as well.

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| Project name in the open card's head | `InboxPage.tsx` expanded head (`a[data-entity=project]`) | expert only (1280) | Repeats the project group heading right above | – |
| "task KB-1" | `:2545-2562` (`linked-tasks`) | keep | Entity link to the task | – |
| "by controller:demo" / "by run:<ULID>" | `:2578-2580`, `CreatedBy` `:2266` | expert only | Internal actor name; the task link already says what it is about | "asked by the agent working on KB-1" if kept |
| "run 01MA…" (when not the creator) | `:2565-2577` | expert only | Run id | – |
| "default applies at …" | `:2581-2586` | keep | A deadline | "Suggested answer is used at …" |
| CONTEXT section | `:2606-2630` | keep | The why | – |
| OPTIONS with A / B and the `default` badge | `:2737-2755`, `:2178` | keep, badge renamed | The answer | `default` → "suggested" (★ as on the card) |
| Add a note (optional) + textarea | `:2756-2790` | keep | – | – |
| "An option sends it with your note · Enter sends · Shift+Enter…" | `:2789` | expert only | Keyboard hint | – |
| Discuss / Dismiss | `:2711-2728` | keep | – | – |
| "The agent assumed the default for the 1 linked task. Answering with the default resolves it; any other answer creates a 'Revisit assumption' task…" | `answerHint` `:355-366` | on demand | Three lines of mechanics under every question; a (?) next to OPTIONS | "If you pick something else, the agent gets a task to redo it." |
| THREAD (0) · "No messages yet." · reply box | `:2864-2870` | on demand | An empty thread takes about 100 px; Discuss starts a conversation. Show the section only when it has messages | – |

**Counts (simple → mockup):**

| Width | Buttons | Links | Words |
|---|---|---|---|
| 1280 | 70 → 64 | 5 → 4 | 642 → 397 |
| 390 | 47 → 46 | 2 → 2 | 568 → 349 |

The 1280 button count stays high only because the mockup tool lost a race: the toolbar re-rendered after the item
loaded, so the type chips and selects reappear in `inbox-item-mockup-1280.webp`. With them hidden, the page is about
49 buttons, as on `/inbox`.

**Images:**

- Before: [1280](../shots/inbox-item-simple-1280.webp), [390](../shots/inbox-item-simple-390.webp)
- Annotated: [1280](../shots/inbox-item-annotated-1280.webp), [390](../shots/inbox-item-annotated-390.webp)
- Mockup: [1280](../shots/inbox-item-mockup-1280.webp), [390](../shots/inbox-item-mockup-390.webp)

## Controller (`/controller`, global controller chat)

**Main question:** what is the controller doing or saying, and how do I tell it something?

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| Chats "2 of 5" | `GlobalChats.tsx:273` | expert only | The open-chat limit; the limit message (`:53`) appears when it matters | – |
| Main chat row: star, title, status pill, time | `GlobalChats.tsx:150-180` | keep | Navigation | "active" → "working", "sleeping" → "idle" |
| "Main · inbox and notices" under Main chat | `GlobalChats.tsx:166-169` | expert only | Routing detail; the star marks the main chat | – |
| "Main" pill beside the chat title | `GlobalChats.tsx:237` | expert only | Repeats the star and the title "Main chat" | – |
| running / sleeping pill | `ControllerChat.tsx:627-640` | keep | Is it doing something | "sleeping" → "idle" |
| node offline pill / line | `:641-645`, `:765-772` | keep | Explains why nothing happens | "Computer pi5-master is offline — your message waits until it is back" |
| Context meter "context 7k / 400k" (phone: "7k") | `ContextMeter` `:1289`, used `:646-655` | expert only | Model internals; the warning strip (`:393-420`, `:785-800`) still appears when it matters | – |
| Session stats "$0.0017" | `Transcript.tsx:395-415` | on demand | Spend belongs on Usage; reachable from the ⋯ menu | – |
| Transcript filter All / Messages / Tools / Problems | `Transcript.tsx:186-230`, `:300-330` | expert only | Debugging view | – |
| Expand all tool calls | `Transcript.tsx:334-336` | expert only | Debugging | – |
| Compact / Sleep / Fresh context icon buttons | `ControllerChat.tsx:669-700` | on demand | Housekeeping; fold them into the ⋯ menu at every width (phones already do, `:705-745`) | Fresh context → "Start over from a summary"; Sleep → "Let it rest" |
| "session ab830ce3-7e86 · started 1 min ago" | `Transcript.tsx:1083-1088` | expert only | Session id | – |
| Tool call rows ("Read /workspace/note.txt ok · 2 lines") | `ToolRow`, `Transcript.tsx:1000` | on demand | Fold the tool calls of a turn into one "Did 3 steps ›" line | – |
| Message time "owner · 15:26:42" | `Transcript.tsx:759` | keep, shorter | – | "You · 15:26" (seconds on hover) |
| Reply text | – | keep | – | – |
| Usage line "usage claude-haiku-5-5 4 in · 73 out · 37k cache · $0.0017" | `Transcript.tsx:1003-1025` | expert only | Tokens and model per turn | – |
| "turn finished 15:26:48" (`turn failed` stays) | `Transcript.tsx:1027-1037` | expert only | The reply shows the turn is done; a failure must stay visible | – |
| Composer, attach, image, send | `ui/Composer.tsx` | keep | – | – |
| Model · effort chip "claude-sonnet-5-5 · medium" | `ui/ModelPicker.tsx` in the composer | on demand | Behind the composer's ⋯ / settings; the default is fine | – |
| "Enter sends · Shift+Enter or Ctrl+Enter for a new line · paste or drop…" | composer hint | expert only | Keyboard hint (already hidden on phones) | – |

**Counts (simple → mockup):**

| Width | Buttons | Links | Words |
|---|---|---|---|
| 1280 | 11 → 5 | 2 → 2 | 124 → 57 |
| 390 | 7 → 5 | 0 → 0 | 85 → 54 |

**Images:**

- Before: [1280](../shots/controller-simple-1280.webp), [390](../shots/controller-simple-390.webp)
- Annotated: [1280](../shots/controller-annotated-1280.webp), [390](../shots/controller-annotated-390.webp)
- Mockup: [1280](../shots/controller-mockup-1280.webp), [390](../shots/controller-mockup-390.webp)

## Project controller tab (`/projects/shop/controller`)

**Main question:** what is this project's controller doing, and how do I tell it something?

The shared project header is another analyst's. It stays visible in the mockups.

The chat area takes every Controller decision above. The tab also has these elements of its own:

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| "Controller" entry at the top of the Conversations card | `ChatsPage.tsx` / `nav[aria-label=Conversations]` | keep | Switches to the controller conversation | – |
| Chats list: title, status pill, time | `ChatsPage.tsx` | keep | – | "stopped" → "ended" |
| "claude · claude-sonnet-5-5" per chat | `ChatsPage.tsx:183` | expert only | Provider and model | – |
| "Show earlier session (2 more)" | `EarlierSessions.tsx:76` | keep, reworded | Real history | "Show earlier conversation (2 more)" |
| Code block, entity links (SHO-1), external link | transcript | keep | Content | – |

**Counts (simple → mockup, including the shared project header):**

| Width | Buttons | Links | Words |
|---|---|---|---|
| 1280 | 14 → 9 | 13 → 13 | 231 → 167 |
| 390 | 6 → 4 | 5 → 5 | 97 → 67 |

**Images:**

- Before: [1280](../shots/project-controller-simple-1280.webp), [390](../shots/project-controller-simple-390.webp)
- Annotated: [1280](../shots/project-controller-annotated-1280.webp), [390](../shots/project-controller-annotated-390.webp)
- Mockup: [1280](../shots/project-controller-mockup-1280.webp), [390](../shots/project-controller-mockup-390.webp)

**Notes on the tool:**

- The mock-up script sets only `localStorage`. When the master preference is `expert`, the sidebar and project tabs
  render in expert mode; that happened during later probes. The rules do not depend on the mode.
- The seeded project chat is asleep, so it has no Sleep button. That rule was left out of
  `project-controller.json`.

## Proposed task(s)

### 1. Simple mode: Inbox and Needs me show only what answering needs

**Files:**

- `packages/web/src/pages/InboxPage.tsx`
- `packages/web/src/pages/inbox/InboxGroups.tsx`
- `packages/web/src/pages/inbox/CardAnswers.tsx`
- `packages/web/src/pages/NeedsMePage.tsx`
- `packages/web/src/ui/uiMode.ts` (`useSimple`)
- `e2e/screens-inbox.spec.ts`

**Acceptance criteria:**

1. In simple mode the Inbox hides these (expert only):
   - the type chips;
   - the header counts at 1280;
   - Select;
   - "n items · oldest x";
   - the "Not tied to a task/project" headings;
   - the `low` pill;
   - the FYI option line with `default`;
   - `gate <name>`;
   - the item head's "by <actor>" / "run <id>";
   - the keyboard hint under the note.

   Sort and status move behind a Filter button at every width, as on phones.
2. These become on demand:
   - "Approvals never auto-answer" and "No default · waits for you" become a tooltip;
   - the digest reference chips show only when the digest is open;
   - the default / "Revisit assumption" explanation goes behind a (?);
   - an empty thread section is hidden.
3. Needs me in simple mode drops:
   - the "Recommended X" line (the ★ on the button stays);
   - "Blocks node …" on health items;
   - "Open in Inbox" (Open ↗ stays);
   - `gate <name>`;
   - the same auto-answer hints as the Inbox.
4. Plain wording in simple mode:
   - "confirms itself in" → "OK'd automatically in";
   - `default` → "suggested";
   - "Blocks" → "Holds up".

   Answer, approve, Got it, OK all and Discuss work unchanged, and entity links stay.
5. Expert mode is unchanged: the existing Inbox and Needs me e2e screens and unit tests pass without edits.
6. One e2e `test.step` in `e2e/screens-inbox.spec.ts` covers `/inbox`, `/inbox?item=<question>` and `/needs-me` at
   1280 and 390 in both modes. It asserts that the hidden elements are absent in simple mode and present in expert
   mode.
7. Vitest component tests cover the visibility logic in both modes:
   - an `InboxGroups` / card test (counts line, `low` pill, gate, auto-answer hint);
   - a `NeedsMeCard` test (Recommended line, Open in Inbox).

### 2. Simple mode: the controller chat shows the conversation, not the session

**Files:**

- `packages/web/src/pages/controller/ControllerChat.tsx`
- `packages/web/src/transcript/Transcript.tsx`
- `packages/web/src/pages/controller/GlobalChats.tsx`
- `packages/web/src/pages/chats/ChatsPage.tsx`
- `packages/web/src/ui/Composer.tsx` / `ModelPicker.tsx`
- `e2e/screens-chat.spec.ts`

**Acceptance criteria:**

1. In simple mode these are hidden:
   - the context meter (the refresh warning strip still appears past the threshold);
   - the transcript filter;
   - Expand all;
   - the session line;
   - per-turn usage lines;
   - "turn finished" ("turn failed" stays);
   - the composer's keyboard hint;
   - "n of m" chats;
   - "Main · inbox and notices";
   - the "Main" pill;
   - provider · model in the chats lists.
2. Compact, Sleep, Fresh context and session stats sit in the ⋯ menu at every width. The model · effort chip moves
   behind the composer's menu.
3. A turn's tool calls fold into one "n steps ›" row that expands on click. Errors and owner requests are never
   folded.
4. Plain wording in simple mode:
   - "sleeping" → "idle";
   - "Fresh context" → "Start over from a summary";
   - "Show earlier session" → "Show earlier conversation";
   - the node-offline line says "computer".
5. Expert mode is unchanged: the existing chat e2e screens and the `ControllerChat` / `Transcript` tests pass without
   edits.
6. One e2e `test.step` in `e2e/screens-chat.spec.ts` covers `/controller` and `/projects/<p>/controller` at 1280 and
   390 in both modes.
7. A vitest component test (`ControllerChat.test.tsx` / a Transcript test) checks, in both modes, which status-bar
   items and transcript blocks render, including the tool-call folding.

### Possible duplicates

`vibem search`:

| Query | Hits |
|---|---|
| "simple mode inbox type chips" | none |
| "simple mode inbox" | VM-2180 (in_progress, this research) |
| "simple mode controller" | VM-1779 (done, navigation only), VM-2180 |
| "controller chat simple mode context meter" | none |
| "transcript usage line session line" | VM-385 (done, separators of the usage line), VM-623 (done, run page cosmetics). Neither is a duplicate |
| "inbox gate auto-answer hint" | VM-254 (done, assumption semantics), VM-1807 (done, stale sweep). Neither is a duplicate |
| "needs me recommended line" | no task hits |
