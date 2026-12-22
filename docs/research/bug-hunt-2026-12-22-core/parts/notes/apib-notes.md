# Notes, area `apib` (rights and answers of the HTTP API, second part)

Paths without a folder are under `packages/master/src/`. "By test" = a throwaway test through `app.inject`, deleted
afterwards; everything else is reading. Findings and leads about rights are in the private notes of this area.

## Read, no defect found

By test:

- Every GET route open to controllers or runs, called with a project controller token and a run token of one project
  while a second project held marker data: the results are in the private notes.
  Not seeded, so not covered: lanes, runbooks, schedules, MCP servers, pipelines, project config.
- Unknown query parameters on list routes: 400 as documented. Unknown body keys are dropped without a message; API.md
  says so.
- Removing a node closes its channel.

By reading:

- `nodes/prune.ts`: `only` can only narrow the plan the master made.
- `api/nodes.ts` after line 400: delete, join (a join under an existing name closes the old socket), mounts, env.
- `api/register.ts`, `auth/authorize.ts`, `auth/permission-routes.ts`, `events/ws.ts`, `web.ts`, `api/preview.ts`,
  `runs/uploads.ts` (an upload id belongs to its actor), `api/`: activity, search, history, jobs, mcp, integrations,
  artifacts, test-machines, tokens, wait, inbox, the usage and permission routes of runs.
- `app.ts`, parts only: the hooks at the top, 1115-1535, 4275-4330, 4775-4835, 6385-6582.

## Refuted

- 500 for artifact names outside Latin-1 in `Content-Disposition`: the name schema refuses them (by test).
- `/usage/accounts` shows all projects: documented in API.md.
- `deleteNode`, `listMcp`, `getMcp`, `startChat`, `exportMemory` without a capability: a deliberate list in
  `permission-routes.test.ts`.
- Deep links with a dot answer 404 in `web.ts`: the UI links I looked at use ids and slugs only.
- A run started with a lane of another project: the lane is loaded by project.

## Leads

Not proven, all by reading:

- Best one: answers of integration ops and of the MCP proxy are redacted as JSON text and parsed again
  (`integrations/ops.ts:809`, `integrations/mcp-proxy.ts` forward). The pattern for passwords in URLs
  (`packages/shared/src/redact.ts`, `scheme://user:password@`) does not stop at quotes. In compact JSON such as
  `{"url":"https://hub.example.com","mail":"dev@example.com"}` it should match from the URL to the `@` of the next
  field, remove a quote, and `JSON.parse` then fails: a 500 for a normal answer. Test it with exactly this answer.
- `integrations/mcp-proxy.ts`: a `null` element in a batch is a TypeError (500); a rate limit in the middle of a batch
  fails the whole answer after the earlier calls ran; an upstream answer that is not JSON is 500, not 502; server-sent
  events with CRLF line ends are parsed only when the stream ends; two integration names that normalise to the same
  `integration-<name>` collide.
- Checked against `rst-shutdown-node-step`: node connections close before the pipeline jobs stop; already filed there.
- Shutdown (`app.ts`): other long answers hold `app.close()` the same way as `apib-approval-wait-blocks-shutdown` (git
  packs, MCP calls up to 60 s).
- `app.ts` about 5989: `masterLog.close()` runs in preClose, so later shutdown lines may be missing in the kept log.
- GET routes that are not lists drop unknown query keys without a message.

## Not reached

- `app.ts` outside the parts above: most of the wiring and the full shutdown order.
- The built-in registry's `/v2/` rights (area `pipe` read its files); `POST /tasks/bulk` and `/inbox/bulk` item by item.
- `docs/API.md` against the code route by route; the permission catalog against service-level checks.
- WebSocket payloads of each event type per caller.
