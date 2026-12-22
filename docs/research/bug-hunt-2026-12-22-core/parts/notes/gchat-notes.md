# Notes, area `gchat` (third run, 2026-12-22)

Controllers and their chats, follow-ups, chat requests, inbox. Findings: `candidates/gchat-*.json`; their repros share the
helper `repro/gchat-world.ts` (a real RunService and GlobalController, nothing sent). S = `runs/service.ts` on the master.

Pattern behind most findings: there are several ways to give a controller a message (`controllerSend`, `controllerInput`,
`input`, `GlobalController.say`), and the rules "held at the limit", "held while it starts", "not into a session that is
being refreshed" and "to the chat it belongs to" each cover only some of them. One entry for all senders would close
gchat-limit-turn-loses-input, -live-answer-wrong-chat, -live-answer-while-starting, -refreshing-session-swallows-answer,
-owner-check-handed-back-while-starting and -held-messages-twice together.

## Read, no defect found

- `runs/chat-requests.ts`: answer, dismiss and retry reserve the request (a second one gets 409); what an answer applies is
  stored before it is delivered. `chat-follow-ups.ts` conditions, `chat-progress.ts`, `chat-forms.ts`, `chat-secrets.ts`,
  `chat-owner-actions.ts`, `resume-block.ts`, `controller-queue.ts`, `wakeups.ts`.
- `runs/global-controller.ts`, `db/repositories/controller-{pending,chats}.ts`: "make main" swaps sessions and held messages in
  one transaction; the limit of five holds; answers for a closed chat go to the main chat; all `/controller/*` routes pass
  the chat on.
- S 2085-2560 and 2560-3960: input, queue, edit, remove, stop of a turn, limits, moves, held messages, refresh, sleep.
- `inbox/service.ts` 60-1970: synchronous; a second answer gets 409; the default at its time is checked again in its
  transaction. `needs-me.ts`, `stale.ts`, `owner-check-router.ts`, `shared/inbox-bulk.ts`, `api/inbox.ts`.
- `inbox/morning-digest.ts`: due at the end of the quiet hours when its time lies inside them (the weekly report is not).
- `push/service.ts`, `push/slack.ts`, `push/answer-links.ts`: signed, once, seven days, approval flag checked at the press.
- `confirmations/service.ts` (besides the finding), `tasks/followups.ts` (besides the finding).
- `packages/node/src/docker/runtime.ts` 815-1072 (shared session container): joins are serialized; a join while the last
  session leaves falls back to a container of its own; orphan cleanup spares a live holder.

## Refuted

- A window of a session that is just starting: a fresh session has none yet, a resumed one queues the answer (VM-172).
- `run.started` delivering held messages twice into one resumed session: it comes after the resume was accepted.
- Queued messages lost at a master restart: documented (DECISIONS: "in memory; lost on a master restart").
- A question closed as stale because it repeats an answered one, with its task left `blocked`: an item with an open task
  never goes stale for that reason.
- Several answers of one bulk call to a sleeping controller: they arrive in the same tick and are all delivered.
- `controllerPending.setLimit` is per project, not per chat: the event of the freed account delivers all chats' messages.

## Leads

1. Follow-up at its expiry: `checkFollowUp` settles (expires) before it looks at the condition. A condition that came true
   while the master was down past `expires_at`, or `--when in:2h --expires 2h`, ends as "expired" although it holds.
2. Archive, then resume a project: its open items were closed (VM-677), tasks they blocked stay `blocked` without an item, and
   nothing asks the owner again. SPEC says linked tasks are not touched; the effect after a resume is not described.
3. `InboxService.expireDue()` and `FollowupService.check()` loop without a try per item: one item that throws every time would
   stop all later ones on every sweep. No realistic throw found.
4. `openChat` with a first message that is refused (no node, limit of runs) leaves an empty chat that counts to the five.
5. Codex controllers with queued messages: `resumeQueued` calls `input` directly and passes the automatic refresh at the
   context limit (`controllerSayNow`) by.
6. Two first messages with attachments at once: `start()` awaits their validation before it creates the run; both may start
   a session.

## Not reached

`chat-files.ts`, `chat-logins.ts`, `chat-data.ts` (tables and charts), `health.ts`, `health-events.ts`, `master-down.ts`,
ntfy, matrix and discord channels, the web pages of chats and inbox, the CLI side of chats, controllers of paused projects.

## Fifth run (the lead's own reading)

- Read: `inbox/health.ts` in full. Leads, from reading only: a health item that comes back within six hours stays quiet
  even when it now has a higher urgency (an open item with a higher urgency notifies again); a reopened item takes over
  title, text and urgency, but keeps the node, run, account and options of the first time.
