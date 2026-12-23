# Notes, area `clib`: the CLI, second part (third run)

The hunter was cut off by the account's usage limit before it wrote its notes. The lists below come from its commands.

## Read, as far as its commands show

"Opened" does not mean "finished": treat these files as started.

- `packages/cli/src/commands`: accounts, admin, artifacts, automations, browsers, by-name, cycle, dbmaint, diagnoses, flaky, inbox, integrations, lanes, mcp, nodes, ops, packages, permissions, project-archive, project-config-sync, project-pins, project-template, provisions, registry, run-profile, runbooks, runs, schedules, self-update, skills, slugs, tasks, terminals, tools, usage, waits
- `packages/cli/src`: attachments, command, context, http, import-folder, index, io, mcp-entry, mcp, output, raw, repo-git, resolve, review-sync, self-update, settings, suggest, tar-stream
- `packages/shared/src`: wait
- `packages/shared/src/client`: client, core

## Not reached

Files of the area its commands never opened:

- `packages/cli/src/commands`: chat-requests, containers, core, doctor, forge, index, knowledge, system, test-machines
- `packages/cli/src`: bin, bundle-entry, command-lint
- `packages/shared/src/client`: uuid

## Fifth run (the lead's own reading)

- Sound: `packages/shared/src/wait.ts` (end statuses of jobs and pipeline runs match their schemas; an artifact wait looks
  at the newest 200 only), `packages/shared/src/client/core.ts`.
- Lead: `client/core.ts` reads the body (`res.text()`) outside the try, so a connection cut in the middle of an answer
  throws a plain error instead of `ApiError` status 0. Missing: does the CLI's retry treat it differently?
