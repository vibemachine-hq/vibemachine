# rights: notes for the next run (VM-2222, stopped early at 11:22 UTC by the lead)

Tree cec7f7cf8. Four findings are proven, each with a failing test: `rights-packages-query-project-bypass`,
`rights-terminal-survives-signout`, `rights-confirm-replay-drops-if-match`, `rights-confirm-running-after-restart`.
Everything below comes from reading only: no test was run for any lead. Paths are under `packages/master/src/`
unless given in full.

## Leads

- api/schedules.ts:36 `createSchedule`, api/pipelines.ts:45 `createPipeline`, api/integrations.ts:100 `callIntegrationOp`: body `project` with `?project=<own>`, the hole of the packages finding (auth/authorize.ts:99). Check whether the services compare the body's project with the caller; if not, add them to that finding (same root cause).
- inbox/service.ts:1528 `bulk()`: `acknowledge` never asks for capability `inbox.acknowledge`, the single routes (api/inbox.ts:88, :91) do. Sibling of VM-2010. Test: owner denies it to `global_controller`, then POST /inbox/bulk {action: acknowledge}; copy `rights-bulk-ops-ignore-route-capability-deny.test.ts` of the 2026-12-15 hunt.
- api/browsers.ts:72, api/preview.ts:272 and :342: WebSocket proxies check the credential only at the upgrade, like the terminal finding. Needs a repro each, or goes into that fix.
- api/nodes.ts:125-129 and :141-158 (`?follow=true` log streams) and the node channel `/nodes/ws`: does a stream end when its token is revoked or the node is deleted? Same class.
- packages/service.ts:735-748 `requestState()`: loads the `approval` item with a gate check but no project check and returns the owner's answer text. Test: a run of project A asks GET /packages/requests/state?approval=<rejected item of B>.
- confirmations/service.ts:251 (`retry`): a `failed` confirmation is consumed only in `commit`, after the handler. Two concurrent repeats with the same X-Vibem-Confirm may both run. Test with a slow handler.
- app.ts ~4804: `onAnswered` runs in `setImmediate`. A crash between the answer and the execution leaves `pending` plus an approved card until the expiry sweep. Narrow; the startup sweep proposed for `running` rows should cover it.
- Graceful stop during a confirmation replay (app.ts:4779 executor): does `app.close()` wait for it? Decides how often the `running` finding happens.
- api/register.ts:64 `NOT_IDEMPOTENT` and :454: the file upload of `/runs/:id/test-machines/:tm/files` (packages/shared/src/api/routes.ts:5149, :5160) is not listed, so with an `Idempotency-Key` `stableJson` walks a stream body. Suspect a 500 since VM-2004. The CLI sends no key there.
- api/artifacts.ts:184: artifact name goes raw into `content-disposition` (only `"` removed); api/files.ts:248 uses `attachmentHeader()`. Suspect a 500 for names outside Latin-1. First check how artifacts/service.ts cleans names.
- api/register.ts:71 and :255: writes to a trashed project are refused only when the target resolves to a project. Check POST /tasks/bulk (api/tasks.ts:504), /history/revert (api/history.ts:28) and /history/undo (:43) in the services.
- api/history.ts:43 `undoHistory` has no capability: does an explicit deny of history revert or config writes hold for it? Also :18, :25, :28: project checks for a project controller.
- `POST /wait` (`waitFor`, scopes O C R, body `kind, id, task, run, step`): are the ids confined to the caller's project?
- VM-2009 siblings: `cancel`, `revert`, handoff, notes, assumptions, PATCH and bulk actions by a run on a task another run holds.
- Ids in filters and nested ids: `/activity?run=`, `/artifacts?task=`, `/search`, `?run=` on files routes; milestones, lanes, pause points and `run_id` of flaky tests under `/projects/:id`.
- runs/uploads.ts:41 `UploadStore`: is an upload id bound to its caller and project?

## Read and found sound (by reading, not by tests)

- auth: login, setup and password flow, rate limiter, origin/host/trusted-network checks, bearer before cookie, session expiry, token resolution and revocation at run end, permission resolution and presets.
- api/register.ts: idempotency is keyed per credential. Confirmations: fingerprint, actor binding, one winner for pending → running, replay nonce of one use.
- events/ws.ts: credential recheck before replay, on delivery, on ping and on sign-out.
- inbox: a second answer gets 409, approvals are owner-only, the `confirm` gate cannot be created by callers; bulk and clear-stale stay in the caller's project.
- Own check of a body project: createInboxItem, editToolList, requestTools, requestPackages, createSkill, clearStaleInboxItems, inbox bulk.

## Not reached

- Rest of `api/`: accounts, activity, automations, chat-requests, config, dbmaint, files, flaky-tests, git, git-links, history, integrations, lanes, list (cursors), memory, milestones, native-bundles, permissions, preferences, project-archive, projects, prompts, push, repos, runbooks, runs, search, secrets, templates, token-inbox, vibem-mcp.
- events/outbox.ts, security/, preferences/, artifacts/, memory/, jobs/, most of server.ts.
- Inbox: answer links, live answers, owner actions, follow-ups to chats; morning digest and weekly report across time zones and DST.
- Run tokens on another run's chat requests, follow-ups and chat files; provision and node container routes for runs.
- Documented answers (status, codes, paging, `next_cursor`) against the code: not compared systematically.
