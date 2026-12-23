# mdl: models, usage, limits and account rotation (second run)

Findings: `candidates/mdl-*.json`. Proofs run with `tools/vt.sh`.

## Read, no defect found

- `packages/shared/src/config/model-catalog.ts`, `controls.ts` (catalog, retired models), `merge.ts` (built-in rule versions of VM-2217, VM-2027 repair)
- `packages/master/src/integrations/model-catalog.ts`, `runs/model-policy.ts`, `runs/limit-resume.ts`
- `packages/master/src/accounts/{service,history,setup-token,probe}.ts`; `usage/{budget,period,service,insights,task-costs,nodes}.ts` apart from the findings
- node `setup-token.ts`, `login.ts`, `session-copy.ts`, `codex-limits.ts`; adapters `claude.ts`, `codex.ts`, `limits.ts`, `pricing.ts`, `context-window.ts`
- `RunService.resumeLimited`: a refused resume puts account, status and reason back

## Refuted

- A failed move of a kept session leaves the run on the new account without its files: the master resets `account_id` when the node refuses.

## Leads

- `mergeModelCatalog`: an answer without any maintained model gives `Math.min()` = Infinity, so no new model is offered although the comment says "without a date to compare it is offered". Needs an API answer that lists none of our models (old install, restricted workspace).
- `AccountService.setState(limited)` overwrites `invalid` / `exhausted`; the state then expires to `ok` (service.ts, `observe`). Missing: a real order of events in which a limit follows an auth failure on the same account.
- `rate_limit_event` with `status: rejected` and `isUsingOverage: true` is read as a limit; whether the CLI goes on with paid usage then is not checkable offline.
- `limitFromText` also matches "Context limit reached", "Budget limit reached", "Concurrent subagent limit reached" (strings of the CLI 2.1.354). Missing: proof that the CLI prints them as an error result.
- `providerFor` counts an `exhausted` account as serviceable, so runs wait on it instead of switching.

## Not reached

(see the end of the run)
