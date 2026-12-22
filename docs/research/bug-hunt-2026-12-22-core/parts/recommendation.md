## Next run

Run everything from the repo root; `T` stands for `docs/research/bug-hunt-2026-12-22-core/tools`.

1. `pnpm install --frozen-lockfile`, then `sh T/setup.sh` (writes the lists the reviewer brief names to `/tmp/hunt/`).
2. File the proven candidates. For each: `node T/file.mjs check <slug>` runs its test again and lists similar tasks; read
   the code behind it once more and try to refute it; set `title` (at most 195 characters) and `verification` in
   `candidates/<slug>.json`; then `node T/file.mjs file <slug>`. That attaches the test log, files the task as **backlog**
   and moves the candidate into `findings.json`.
3. Check these before filing: `run-pending-stop-drops-queued-exit` fails only when the test drives the dispatcher
   directly (with a real master and node agent the branch merged in 3 of 3 runs); `git-provider-refusal-taken-as-conflict`
   uses scripted provider answers; `node-relay-continuation-no-input` uses a stand-in CLI, not a container.
4. Settle the three VM-1993 suspicions that are still open, then continue the hunt from `parts/notes/`, first where nothing was reached: the master's node service, `workspace.ts` and
   the Docker socket proxy on the node, registry and MCP, kubernetes and portainer targets, webhooks and provider sync,
   placement and resources, the model catalog diffs (VM-2217, VM-2218).
5. `node T/render.mjs` rebuilds `findings.md`. Start three or four reviewers at a time, not ten: this run
   reached its context warning (300k tokens) nine minutes after it had started ten.
