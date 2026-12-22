# Notes, area `rapi` (rights and answers of the HTTP API)

Paths without a folder are under `packages/master/src/`. "By test" = a throwaway test through `app.inject`, deleted
afterwards; everything else is reading. Leads about rights are in the private notes of this area.

## Read, no defect found

By test:

- Paging: 44 list routes with `limit` 1, 2 and 4 against the whole list, rows with equal timestamps included: no row
  lost or repeated. (`/activity` with a run token hits the documented limit of 300 requests a minute.)
- Every route with an id in the path, called with ids of another project by a run token and by a project controller
  token: 403 or 404 everywhere.
- Starting and previewing a run with a task of another project: 404.
- 20 writes of a run on a task another run holds: 409 `taken_by_run`, except the request route
  (`rapi-request-parks-other-runs-task`).

By reading:

- `api/register.ts` (guard, trash check, `If-Match`, idempotency), `api/list.ts`, `api/actor.ts`, `api/owner-only.ts`.
- Route files in `api/`: accounts, activity, automations, chat-requests, config, dbmaint, files, flaky-tests, git,
  git-account, git-links, history, inbox, integrations, jobs, lanes, mcp, memory, milestones, native-bundles, nodes
  (to about line 420), packages, pause-points, permissions, pipelines, preferences, project-archive, projects, prompts,
  provision, push, repos, runbooks, runs, schedules, search, secrets, tasks, templates, test-machines, token-inbox,
  tokens, vibem-mcp, wait.
- `push/answer-links.ts`: signature, expiry, one use; options of an item do not change after its creation.
- `nodes/provision-sessions.ts`: a run reaches its own session only.
- The answer listeners in `app.ts` for placement waits, pause points, guards, config sync, provisioning and merge holds
  match on fields a caller cannot set (internal gate, `dedup_key`, `created_by`, stored item id).

## Refuted

- An agent's approval card that links a verified task could complete it, since `inbox/service.ts:1085` takes an approval
  without a gate as the owner's review: `POST /inbox` refuses an approval without a gate, and `owner_task` cards are not
  open to runs.
- `/tasks/bulk` as a way around the review and verify rules: runs may only create there.
- A task filed as a request for another project being offered to runs before it is accepted:
  `db/repositories/tasks.ts:286` leaves it out.
- An artifact name that breaks `content-disposition` (500): the name is encoded.
- A flaky-test report with a run id of another project is accepted (200), but nothing reads or shows that run.
- "Allow this once" on a blocked merge with more than 50 findings accepts the first 50 only: the next round accepts the
  next 50, and the card says how many are left.

## Leads

- `api/register.ts` `NOT_IDEMPOTENT` does not name `copyIntoTestMachine`, a streamed upload: check what a repeated
  `Idempotency-Key` answers there.
- `If-Match` is parsed for every write but only checked where the handler asks for it. Besides the DELETE routes of
  `rapi-delete-ignores-if-match`: `PUT /projects/:id/state`, `PATCH` of flaky tests, controller chats and node devices.
  A check in `register.ts` (header sent, handler never compared it → 400) would find them all.
- `purgeNow()` (`projects/trash.ts:344`) settles nothing outside the project: besides waiting tasks
  (`rapi-purge-leaves-request-waiters`), check follow-ups and `vibem wait` conditions on tasks of a purged project.
- The guards of a run count by a hand-kept list of operations (`guards/service.ts:46`). Other lists of that kind to
  compare with the route table: `NOT_IDEMPOTENT`, the trash exceptions, `ROUTE_CAPABILITIES`.

## Not reached

- `app.ts`: only the answer listeners, not the hooks, the static file and proxy routes or the shutdown order.
- `permissions-catalog.ts` row by row against the routes (the scope matrix test covers the defaults).
- `api/nodes.ts` after about line 420, `nodes/prune.ts` (`only` ids), `integrations/mcp-proxy.ts`.
- `docs/API.md` against the code route by route: status and error codes were compared only for the routes above that had
  a test.
- Unknown query parameters and filters that are ignored without a message.
- What SSE and WebSocket events hold per caller (the `rights` notes read `ws.ts`).
- Starting a run with a lane of another project: the lane setup of the test failed.
