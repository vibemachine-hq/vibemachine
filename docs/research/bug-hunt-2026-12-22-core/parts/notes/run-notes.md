# VM-2222, reviewer `run`: notes for the next run (stopped early, 2026-12-22 11:2x UTC)

Area: run lifecycle on the master, controller sessions, restarts in the middle of a step. Line numbers: tree of cec7f7cf8.
S = packages/master/src/runs/service.ts, D = packages/master/src/runs/dispatch.ts.

## Findings written
- run-sleeping-session-followup-lost.json (filed as VM-2226): 2 tests fail, control passes.
- run-pending-stop-drops-queued-exit.json: fails at dispatcher level only. The real master + NodeAgent test in the same
  file passes (3 of 3 on loopback, exit handled first), so production reach is open. To check: make the node read
  `run.stop` before `welcome` (delay the welcome frame, nodes/service.ts:2998 vs 3010) and see whether the exit is dropped.

## Leads (from reading the code; none has a repro)
1. S:3440 `idle()` + packages/node/src/runs.ts:4240 and 4287: a stop the node accepts during the post-run push, after the
   outcome was decided, looks forgotten: the exit still says `idle` or `limited` + `session_kept`, and idle() clears the
   stop request (only refreshes end there). Check: stop() delivered, then onExit with `limited`, session_kept, on a run
   with session_ref; expect `stopped`, not a kept session LimitedSessions resumes. Siblings VM-93, VM-1803, VM-2014.
2. D:949 `onNodeSessions` + S:3440: a chat or controller session with `stamps.stop_pending` that is gone after a node
   restart goes `idle` and keeps the stamp; S:1617 `finishSoftStops` delivers it only to `running` runs. Suspected: the next
   message resumes it and the 30 s tick then stops it. Check: stop while disconnected, onNodeSessions(node, []).
3. S:2136 `input()` -> S:3758 `wakeElsewhere`: no `run.takeover` check. Suspected: a message to an idle taken-over dev run
   whose account is limited or node is away ends the dev run and starts a `chat` run. Check with the VM-959 setup
   (service.test.ts:906), mode dev + takeover + task in_progress, second account usable; read SPEC 6.6 for the intent.
4. S:2136 `attachments: stored ? [] : attachments`: queued messages with files, resumed by S:3622 `resumeQueued` while the
   session is blocked, seem to reach the fresh session without the files. Sibling VM-1297.
5. S:2216 (`input()` catch) and S:3547 (`resumeLimited` catch) write `status: 'idle'` without checking that the run ended
   while the resume was in flight. Check: hold dispatcher.resume, stop or lose the run, reject; expect it stays ended.
6. D:534 `startOnNode`: no check that the run is still `starting` after awaiting git credentials and known hosts, so
   `run.start` can go out for an ended run. secrets/session.ts:88 refuses secrets to runs not starting/running, so the
   session probably fails there. Check what the node does then, and whether the credentials issued late are released.
   Sibling VM-1276.
7. S:2082 `compact()` goes through input(): during a turn `/compact` is queued and S:2326 `deliverHeld` joins it with other
   queued messages. Joining is documented; whether `/compact` still works when joined is not. Check with two queued items.
8. S:2726 `controllerSend`: held messages are listed, delivered (await), then deleted, without a lock. Check two
   concurrent sends into a running session for a double delivery.
9. runs/global-controller.ts:367 `openChat` creates the chat before its first message is sent; when that is refused the
   chat may stay open and count to the limit of 5. Check docs/API.md for the intent.
10. S:2743 + confirmations/service.ts:721 `takeNotes('controller:global')`: one actor for all global chats, so the outcome
    of an approved call may go to whichever chat the owner writes in next. Check whether a confirmation knows its chat.
11. runs/resume-block.ts:154 `openFollowups`: matches `controller:global` too, so the block of one global chat may list
    follow-ups another chat set. Check with two chats.
12. S:1241 and S:1591 end a run without an exit report ("node unreachable", "not running on its node"). Check that
    `afterEnd` (app.ts:2954) releases its git grants (D:1402 `endGit`) and devices like D:731 `onExit` does.
13. D:627 `started_at` is overwritten on every resume (`first_started_at` kept). Check durations in summary.ts and stats.
14. db/repositories/controller-pending.ts:63 `setLimit` works per project, not per chat: wrong limit shown for other chats?

## Read, no defect found (reading only, no tests of mine)
- D all; S all but place() (~4150-4346) and the tail; global-controller, controller-queue, chat-requests, chat-follow-ups,
  limit-resume, limited-runs, wakeups, resume-block (all in runs/); repositories runs, controller-pending,
  controller-chats, followups. The leads above are the exceptions.
- app.ts 2155-2260, 2480-2640, 2960-3860, 4040-4330, 6230-6420; nodes/service.ts 1440-1660, 2640-2760, 2880-3200.
- secrets/session.ts: secrets only for starting/running runs on their own node. Messages, stop, refresh and held messages
  per global chat are covered by the existing global-controller-chats.test.ts.
- Documented as intended: a master restart forgets in-memory held messages; a failed wake-up resume is only logged; a node
  past the unreachable grace loses its runs; queued messages are joined by `---`.

## Not reached
- runs/: salvage, summary, context, diagnoses, attachments, uploads (quota, expiry, ownership), test-machines, side-modes,
  chat-progress, chat-files, stall, setup-hold, setup-retry, push-denied, owner-only-cards; api/runs.ts; transcripts/;
  tasks/followups.ts; auth/tokens.ts.
- `git show` of VM-2008, 2012, 2013, 2015, 2045, 2047, 2051, 2106, 2121, 2182, 1970; the "unconfirmed" lists of the
  earlier hunts; summaries and costs of resumed runs.
