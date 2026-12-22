# apix: API routes against API.md, their services, inbox answers

## Read, no defect found

"No defect" means none besides the findings filed with the prefix `apix`. Read in full:

- packages/master/src/api/automations.ts
- packages/master/src/api/flaky-tests.ts
- packages/master/src/api/history.ts
- packages/master/src/api/inbox.ts
- packages/master/src/api/lanes.ts
- packages/master/src/api/list.ts
- packages/master/src/api/memory.ts
- packages/master/src/api/milestones.ts
- packages/master/src/api/native-bundles.ts
- packages/master/src/api/permissions.ts
- packages/master/src/api/preferences.ts
- packages/master/src/api/project-archive.ts
- packages/master/src/api/prompts.ts
- packages/master/src/api/push.ts
- packages/master/src/api/runbooks.ts
- packages/master/src/api/search.ts
- packages/master/src/api/templates.ts
- packages/master/src/api/token-inbox.ts
- packages/master/src/api/activity.ts
- packages/master/src/automations/service.ts
- packages/master/src/runbooks/service.ts
- packages/master/src/milestones/service.ts
- packages/master/src/lanes/service.ts
- packages/master/src/preferences/service.ts
- packages/master/src/prompts/service.ts
- packages/master/src/tasks/flaky-tests.ts
- packages/master/src/projects/template-service.ts
- packages/master/src/memory/service.ts
- packages/master/src/memory/export.ts
- packages/master/src/memory/review.ts
- packages/master/src/inbox/morning-digest.ts
- packages/master/src/inbox/weekly-report.ts
- packages/master/src/inbox/controller-requests.ts
- packages/master/src/inbox/stale.ts
- packages/master/src/inbox/refs.ts
- packages/master/src/inbox/context.ts
- packages/master/src/inbox/needs-me.ts
- packages/master/src/db/repositories/search.ts
- packages/master/src/db/repositories/automations.ts
- packages/cli/src/commands/automations.ts
- packages/cli/src/commands/lanes.ts
- packages/cli/src/commands/flaky.ts
- packages/cli/src/commands/runbooks.ts
- packages/cli/src/commands/schedules.ts
- packages/cli/src/commands/project-template.ts
- packages/cli/src/commands/project-pins.ts

Read in part only (line ranges):

- packages/master/src/inbox/service.ts 200-1988
- packages/master/src/inbox/live-answers.ts 1-95
- packages/master/src/auth/permission-routes.ts 1-300 (a table; a test proves it route by route)
- packages/master/src/events/outbox.ts 50-169
- packages/master/src/history/service.ts 1-130, 145-330
- packages/master/src/schedules/service.ts 285-440
- packages/master/src/projects/pause-points.ts 225-420
- packages/master/src/memory/stale.ts, all but its last lines
- packages/master/src/tasks/service.ts 1160-1300 and the two creators of the owner review card
- packages/master/src/tasks/duplicates.ts 1-140
- packages/master/src/push/telegram.ts 255-335
- packages/master/src/push/slack.ts 225-262
- packages/cli/src/commands/knowledge.ts 150-470, 722-800
- packages/cli/src/commands/inbox.ts 420-465

## Refuted

- Automations and schedules refused by the duplicate-task check: only the API routes ask for it.
- Skipped executions count towards `max_per_hour` (sched-notes lead 7): only running, succeeded and failed ones do.
- Digest and weekly report on the days the clock changes: a minute that does not exist fires at the next one, the
  repeated hour is guarded. The report's period of 7 x 24 h is documented.
- A blank lane filter matches all tasks: the schema refuses it. A milestone key clash on PATCH: the key is fixed.
- A deleted memory entry makes the ones it replaced current again; prune marks stale: documented.
- Text-only answers on approvals with a gate, packages, confirmations, held merges: all want the exact option. Only
  the owner review took a text for approval (filed). Telegram refuses such a reply.
- CLI: `runbook set` that loses the devices, dropped options of `schedule set`, a comma in a flaky test's name: true,
  but filed already (clib-small-2).

## Leads (not proven)

- The stale rule on titles (apix-own-questions-go-stale) also reaches the decision on a changed SSH host key
  (app.ts:1859), the config sync approval (app.ts:5655) and controller requests with a repeated title. By reading only.
- `POST /memory/:id/confirm` and `/supersede` take no If-Match although the CLI sends it for `confirm`: same cause as
  VM-2366, add it there.
- `PUT` or `DELETE` of a prompt with If-Match when the prompt was deleted meanwhile: the check is skipped and PUT
  creates it again (api/prompts.ts).
- Lists sorted by a field that changes: flaky tests by `last_seen_at`, milestones by `order`. Same class as
  apix-memory-search-pages-skip. The memory review queue pages by a rank too.
- `PATCH` of a flaky test with `{quarantined: true}` and no reason wipes the stored reason, author and time.
- `GET /projects/:id/state`: `updated_at` is the entry's `created_at`, so it stays old after `PATCH /memory/:id`.
- An unknown event name in an automation (`run.finished`) is accepted without a word; the rule never fires.
- An automation's title after its placeholders are filled may be empty or over 200 characters and is stored so; an
  export and import of the project may then fail.
- `template save --replace` without `--title` resets title and description.
- The weekly report shows a milestone as finished that was reopened later in the week.
- `schedule run` prints a failed fire and seems to exit 0: check against VM-2237.

## Not reached

- packages/master/src/guards/service.ts
- packages/master/src/skills/service.ts, packages/master/src/skills/builtin.ts
- packages/master/src/memory/retention.ts
- packages/master/src/inbox/owner-check-router.ts, packages/master/src/inbox/design-review-router.ts
- packages/master/src/inbox/health.ts, packages/master/src/inbox/health-events.ts
- packages/master/src/inbox/master-down.ts
- packages/master/src/push/service.ts
- packages/master/src/history/service.ts 131-144 (how a skill or pipeline is resolved)
- packages/cli/src/commands/skills.ts, packages/cli/src/commands/permissions.ts
- packages/cli/src/commands/project-archive.ts, the rest of packages/cli/src/commands/inbox.ts
