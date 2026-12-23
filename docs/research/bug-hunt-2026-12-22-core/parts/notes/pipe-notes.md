# pipe: pipelines, registry, MCP, integrations, gates, preview (VM-2222)

Paths are under `packages/master/src`. Findings are in `candidates/pipe-*.json`.

## Read, no defect found

- `pipelines/executor.ts` (order of steps, conditions, retries, `concurrency` queue/cancel/skip, cancel, outputs, masks), `node-scripts.ts`, `targets/{login-http,node,shell,via-node,agent,http}.ts`; `expect` of a git `merge` that fills empty fails the step (it never merges the untested head).
- `registry/builtin/{store,http,auth}.ts`: digest checks, chunk ranges, upload sessions; `facet.ts`, `catalog.ts`, `oci-adapter.ts`.
- `integrations/{smtp-client,notify-smtp,notify-webhook,issue-intake,live-smoke,secrets-vault,legacy-bridge}.ts`: line breaks in headers, dot stuffing, STARTTLS, replies split over packets.
- `secrets/session.ts`, `secrets/transfer.ts`, `preview/host.ts`, `gates/service.ts` (expiry), `api/{integrations,mcp,preview}.ts`.

## Refuted

- `McpRunTokens.serving` compares the raw `mode`: only retired modes differ.
