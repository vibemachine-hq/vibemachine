# auth: sign-in, sessions, tokens, permissions, secrets, TLS, usage (VM-2222), 2026-12-22

Proven (JSON and repro): auth-budget-lowered-again-not-held (P2), auth-node-env-secret-rename (P3),
auth-remote-access-redacts-stored-credential (P3), auth-vuln-scan-skips-lockfiles (P3),
auth-vuln-scan-deleted-project (P3), auth-usage-finished-tasks-counted-again (P3),
auth-secret-dialog-cannot-unscope (P2), auth-secrets-import-deploy-key-orphan (P2),
auth-secrets-import-loses-created-for (P3).

## Read, no defect found

The area, all 33 files in full. master: `accounts/pacing.ts`, `api/{config,doctor,prompts,push,tool-latest,validation-issues}.ts`,
`auth/{allow-all,ask-context,browser,index,network,owner-only-call,rate-limit,routes,service}.ts`, `browsers/service.ts`,
`preferences/service.ts`, `secrets/{inline,key,renamed}.ts`, `security/vuln-scan.ts`, `tls/x509.ts`,
`usage/{budget,index,period}.ts`. shared: `account-plan.ts`, `api/{call-context,index,manifest-gen,query,route}.ts`, `webpush.ts`.
(Findings above are in `inline`, `budget`, `vuln-scan`, `transfer`, `usage-insights` and `VaultSettings`.)

Also in full: `accounts/setup-token.ts`, `auth/{authorize,password,permissions,presets,tokens}.ts`, `secrets/{external,session,transfer,vault}.ts`,
`git/remote-creds.ts`, `push/answer-links.ts`, `tls/{node-tls,polyglot}.ts`,
`usage/service.ts`, `api/{secrets,files,browsers}.ts`, `prompts/service.ts`, `git/merge-scan.ts`, `nodes/mounts.ts`,
`runs/chat-secrets.ts`, `pipelines/secret-uses.ts`, `db/repositories/{usage,account-samples}.ts`, shared `redact.ts`.

In part: `accounts/history.ts` (from 60), `usage/nodes.ts` (from 60), `usage/insights.ts` (1-60, 92-481),
`db/repositories/usage-insights.ts` (from 60), `db/repositories/history.ts`, `jobs/gc.ts` (1-75), `server.ts` (60-291),
`api/register.ts` (130-420), `node/src/{agent,spool}.ts` (session secrets), `api/git.ts` (100-260), `api/history.ts` (20-60),
`push/service.ts` (1-620), `config/service.ts` (205-1065, 1151-1180), `integrations/service.ts`
(158-250, 438-480, 697-712, 1005-1240, 1487-1516, 1618-1690), `nodes/service.ts` (setEnv, mounts), `projects/{history,repos}.ts`,
`git/mirrors.ts`, `git/{ssh,factory}.ts` (60-240, 15-75), `projects/trash.ts` (150-185), `config/settings-archive.ts` (1-135),
`webhooks/git.ts` (1-60, 140-165, 430-475), `extensions.ts` (200-245), `runs/dispatch.ts` (1120-1475), `pipelines/executor.ts` (155-205), `runs/merge.ts`, `tasks/followups.ts`, `registry/service.ts`; `app.ts`: the addSource blocks, the redaction hook,
node env delivery, certificate timer (1363-1382), external secret timer (1200-1225). web: `settings/VaultSettings.tsx` (1-340, 440-760).
`settings/SecuritySettings.tsx`. CLI: `commands/admin.ts` (secret set).

## Refuted

- Login, setup and password change, session sliding and cookies, origin and host checks, trusted hosts, token lookup.
- A controller confirming a dangerous grant itself: `permissions*` is a strict owner key in `checkOwnerOnly`, no preset opens it.
- Web Push encryption, the cut of the topic, VAPID rotation (old subscriptions fail: documented).
- `period.ts`: whole-hour starts are in SPEC. `freeName` never passes 128 characters.
- A lost master.key makes a new key and logs the unreadable secrets: SPEC §12.
- Secret cleanup keeps the secrets of a project in the trash: `projects.list()` includes it.
- A vulnerability task filed again after it was cancelled: SPEC promises no duplicate of an open task only.
- Certificate renewal: checked at start and every 24 h, `setSecureContext` on the running server.
- Secrets import: a project-limited secret without its project here is stored for no project (API.md says so). KDF limits hold.
- External secrets: an expired or refused value is never served; the TTL 0 grace (VM-1285); one read per ref at a time.
  Renaming the integration breaks the refs: filed (VM-2322).
- Live usage is taken back at the minute of the result, not of the call: totals are right, SPEC describes it as provisional.
- repo-notes "taskTransitions losing the previous status through retention" is refuted there, but it is real:
  auth-usage-finished-tasks-counted-again proves it (an edit after the change to done is enough).
- `PUT /prompts/:name` with If-Match on a prompt that is gone creates it: API.md asks for an existing record on POST /secrets only.
- Two external refs read in one outage make their integration `failing` at once: SPEC §17.44.4 counts every failed read.
- `tools/updates.ts:48`, `packages/service.ts:167/383/543` keep the packages of a project in the trash: a restore needs them.
- Run tokens leave the redactor an hour after the run; vault values and provider tokens are not registered that way, so they stay.
- A new value under the same secret name: every reader takes it from the vault per call (git providers, channels, registry, MCP);
  the Slack socket ends when its app token changes.
- Answer links: signature, expiry, one use, approvals per channel at the press; the options of an item never change after creation.

## Leads

- `usage/budget.ts`: items that `closeForProject` resolves (VM-677: archive, trash) have no answer either and count as dismissed after a restore.
  Same cause as auth-budget-lowered-again-not-held; no repro of its own.
- `integrations/service.ts` delete(): cached values of a deleted `secrets` integration are not forgotten, so a new one under the same name
  may answer with the old value until the TTL; a delete does not name the refs that use it (roles only).
- `config/settings-archive.ts:47` NODE_FIELDS leaves out a node's env vars and mounts without a note. SPEC §17.16.1 lists the fields that
  travel, without these two: an oversight or meant?
- `tls/x509.ts` ipBytes: a dotted IPv4-mapped IPv6 address or a zone id gives a malformed SAN; a trailing-dot name in
  `VIBEM_PUBLIC_HOSTS` may re-issue the certificate at every check.
- `browsers/service.ts` open() takes the first capable node without looking at drain or project limits.

## Not reached

- `auth/permission-routes.ts`, the rest of `config/service.ts` and `integrations/service.ts`.
- Passkeys, device links, second factor: this master has none (no hit in SPEC, API.md or the sources).
- The web side of sign-in, preferences and usage (only Settings › Secrets was read); the CLI's own token handling.
