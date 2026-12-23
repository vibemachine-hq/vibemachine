# rights: notes for the next run (VM-2222, stopped early at 11:22 UTC by the lead)

Tree cec7f7cf8. Proven, each with a failing test: `rights-confirm-replay-drops-if-match`,
`rights-confirm-running-after-restart`.
Everything below comes from reading only: no test was run for any lead. Paths are under `packages/master/src/`
unless given in full.

## Leads

- app.ts ~4804: `onAnswered` runs in `setImmediate`. A crash between the answer and the execution leaves `pending` plus an approved card until the expiry sweep. Narrow; the startup sweep proposed for `running` rows should cover it.
- Graceful stop during a confirmation replay (app.ts:4779 executor): does `app.close()` wait for it? Decides how often the `running` finding happens.
- api/register.ts:64 `NOT_IDEMPOTENT` and :454: the file upload of `/runs/:id/test-machines/:tm/files` (packages/shared/src/api/routes.ts:5149, :5160) is not listed, so with an `Idempotency-Key` `stableJson` walks a stream body. Suspect a 500 since VM-2004. The CLI sends no key there.
- api/artifacts.ts:184: suspect a 500 on the download of an artifact whose name is outside Latin-1; api/files.ts:248 uses `attachmentHeader()`. First check how artifacts/service.ts cleans names.

## Read and found sound (by reading, not by tests)

- auth: login, setup and password flow, rate limiter, origin/host/trusted-network checks, bearer before cookie, session expiry, token resolution and revocation at run end, permission resolution and presets.
- api/register.ts: idempotency is keyed per credential. Confirmations: fingerprint, actor binding, one winner for pending → running, replay nonce of one use.
- events/ws.ts: credential recheck before replay, on delivery, on ping and on sign-out.
- inbox: a second answer gets 409, approvals are owner-only, the `confirm` gate cannot be created by callers; bulk and clear-stale stay in the caller's project.

## Not reached

- Rest of `api/`: accounts, activity, automations, chat-requests, config, dbmaint, files, flaky-tests, git, git-links, history, integrations, lanes, list (cursors), memory, milestones, native-bundles, permissions, preferences, project-archive, projects, prompts, push, repos, runbooks, runs, search, secrets, templates, token-inbox, vibem-mcp.
- events/outbox.ts, security/, preferences/, artifacts/, memory/, jobs/, most of server.ts.
- Inbox: answer links, live answers, owner actions, follow-ups to chats; morning digest and weekly report across time zones and DST.
- Chat requests, follow-ups and chat files; provision and node container routes.
- Documented answers (status, codes, paging, `next_cursor`) against the code: not compared systematically.
