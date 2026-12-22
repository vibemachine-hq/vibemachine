## Next run

Run everything from the repo root; `T` stands for `docs/research/bug-hunt-2026-12-22-core/tools`.

1. `pnpm install --frozen-lockfile`, then `sh T/setup.sh` (writes the lists the briefs name to `/tmp/hunt/`).
2. Unpack the newest `hunt-snapshot-*.tgz` (artifact of VM-2222) over this folder. It has what git ignores: `candidates/`,
   `private/` and the repros of everything that is not filed yet.
3. File what has the verdict `confirmed`: `node T/file.mjs check <slug>`, then `node T/file.mjs file <slug>`; small ones of
   one component first become one candidate (`merge`). Security holes first, then by priority.
4. Give the candidates without a verdict to second readers (`verifier-brief.md`), about ten each, three or four readers at
   a time. Ten agents at once used up an account's 5-hour limit in 40 minutes.
5. Then hunt where nobody was: rights and answers of the HTTP API; migrations, backups, retention and memory;
   controller chats, follow-ups and the inbox; the master's node service; the second part of the CLI; updates and the
   native install. The "Not reached" lists above name the files.
6. Before every commit: `node T/render.mjs`, then `node T/stage.mjs`, and read the lines it prints. Never use `git add` on
   this folder. Save work in progress with `T/snapshot.sh`.
