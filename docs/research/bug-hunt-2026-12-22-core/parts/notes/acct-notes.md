# acct: AI accounts, models, limits and usage (VM-2222), stopped early on 2026-12-22

Proven, JSON and repro written: codex-resume-usage-cumulative (P2), login-check-403-api-key (P2), stale-auth-error-new-credential (P2), failed-session-proves-login (P3).

## Leads (from reading only, none has a repro)
- packages/master/src/accounts/login-check.ts:87: any 403 permission_error counts as a proven setup token. Suspect a revoked token also gets 403 "OAuth token has been revoked" (that text is in the installed Claude CLI, its HTTP status is not visible there). Check: the real status and body for a revoked token; if 403, a revoked token shows as proven.
- packages/master/src/usage/service.ts:151: background subagents may count twice. Their usage_live after a turn's result stays if a new session event settles it, then the next result's model_usage_since_last_result covers it again. Check: does the real CLI print system init per turn? Run 01MAEPG77NDWRKNB2DWEZ9ET08 had usage equal to usage.live in all samples (228 to 369 requests, 11:09 to 11:15 UTC), so no result yet and no evidence either way.
- packages/master/src/app.ts:4180: a kept limited run of a design variant may move to an account outside its variant's list, the query has no names (VM-504; sibling of VM-2029). Check: how a run records its variant.
- packages/master/src/accounts/service.ts:55: a model-only weekly limit (seven_day_opus) limits the whole account, and a sibling report with free 5 h and 7 d windows clears it at once. Check: SPEC on model windows, then a repro with both events.
- packages/master/src/accounts/service.ts:379: a fresh credential keeps the old provider_limits, so used-up windows of another subscription may block the account until their reset. Check: placement with such windows after a paste.
- packages/master/src/accounts/service.ts:1381: a late limit event replaces invalid or exhausted with limited, which later expires to ok. Check: can an old session still report a limit after the account turned invalid?
- packages/master/src/accounts/limits.ts:83: with on_limit ask the item may say every account is limited while another is usable, and the earliest reset also counts disabled accounts. Check: a repro with two accounts, one disabled.
- packages/node/src/account-auth.ts:147: any read error of the credential file (EACCES, EMFILE), not only a missing file, becomes refused and marks the login invalid. Check: which errors reach this line, repro with an unreadable file.
- packages/node/src/agent.ts:950: login_done is sent only while the socket is open, so a re-login that succeeds during a disconnect stays failed on the master. Check: resend on reconnect.
- packages/node/src/runs.ts:1766: the login directory is chosen differently here, in account-probe.ts (loginKey) and capabilities.ts (accountLogin) when both accounts/<id> and accounts/<name> exist. Check: whether both can exist after a rename.
- packages/agent-adapters/src/context-window.ts:14: 200k for the aliases opus and sonnet and for older models. Check: who uses it (checkContext) and the real window.
- packages/agent-adapters/src/pricing.ts: fable-5-2 cache_read 0.2 against input 8 looks low. Check: the provider's price list and VM-2217/2218.
- packages/node/src/account-probe.ts: the probe result auth_failed is not used by AccountProbes.refresh (packages/master/src/accounts/probe.ts). Check: SPEC on what a failed probe login should do.

## Reviewed, looked sound
- Locks between login check, probe, device login and sessions; stale locks by incarnation (packages/node/src/data-dir.ts).
- LimitedSessions: overlapping ticks, holds, expiry (runs/limit-resume.ts). CodexRolloutTail: turnStarted, settle, fromEnd (codex-limits.ts).
- mergeModelCatalog new-model logic and ProviderModels refresh. resetFromText just after the reset. Credential delivery for probes.
- A 401 on an unexpired node login counts as refused by design (VM-2208).
- Read in full without a further finding: accounts/{probe,pacing,strategy}.ts, runs/model-policy.ts, usage/{period,task-costs}.ts, api/accounts.ts, shared config/{model-catalog,controls}.ts.

## Not reached
- accounts/{setup-token,history}.ts, usage/{budget,insights,nodes}.ts and the usage repositories.
- The account re-check in the dispatch start transaction, account order with 5 parallel dev runs, copyProviderSession, run-profile helpers.
- Diffs of VM-2217, VM-2218, VM-2189 (git show 1e0758d97 d8701ea4c a024814c9 32a4ca929 ac4096554 050f46e59); retired model rules.
- Secrets in logs, events and API answers: only seen in passing. packages/node/src/{mcp,conformance}.ts.
