## Next run

1. `pnpm install --frozen-lockfile`, then `tools/setup.sh`.
2. File the proven candidates. For each: read the code behind it once more and try to refute it, set `title` (short) and
   `verification` in `candidates/<slug>.json`, then `node tools/file.mjs file <slug>` from the repo root. It attaches the
   test log, files the task as **backlog** and moves the candidate into `findings.json`.
3. Check these before filing: `run-pending-stop-drops-queued-exit` fails only when the test drives the dispatcher
   directly (with a real master and node agent the branch merged in 3 of 3 runs); `git-provider-refusal-taken-as-conflict`
   uses scripted provider answers; `node-relay-continuation-no-input` uses a stand-in CLI, not a container.
4. Continue the hunt from `parts/notes/`, first where nothing was reached: the master's node service, `workspace.ts` and
   the Docker socket proxy on the node, registry and MCP, kubernetes and portainer targets, webhooks and provider sync,
   placement and resources, the model catalog diffs (VM-2217, VM-2218).
5. `node tools/render.mjs` rebuilds `findings.md`. Prefer three or four reviewers at a time to ten: ten used up one
   run's context in 15 minutes.
