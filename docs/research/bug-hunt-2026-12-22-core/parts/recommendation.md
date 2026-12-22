## Next run

Run everything from the repo root; `T` stands for `docs/research/bug-hunt-2026-12-22-core/tools`.

1. `pnpm install --frozen-lockfile`, then `sh T/setup.sh` (writes the lists the briefs name to `/tmp/hunt/`).
2. Unpack the newest `hunt-snapshot-*.tgz` (artifact of VM-2222) over this folder. It has what git ignores: `candidates/`,
   `private/` and the repros of everything that is not filed yet. Everything with the verdict `confirmed` is filed.
3. Give the waiting candidates to second readers (`verifier-brief.md`), about ten each, `private/` first. A `state` field
   says where a hunter was cut off before the write-up. Candidates of one topic go to one reader, who merges what one task
   should fix: the `gchat` ones (their notes name a pattern behind six of them), self-update, native uninstall, the
   update check.
4. File what they confirm: `node T/file.mjs check <slug>` (`NO_RUN=1` when the reader has just run the tests), then
   `node T/file.mjs file <slug>`. Security holes first, then by priority. The guard allows 50 tasks per run; ask the
   controller early for more, the raise only works once a call was refused.
5. Then go on hunting (`reviewer-brief.md`): the files under "Not reached" of migrations, node service, CLI and updates;
   then placement and webhooks, whose hunters left no list of what they read; then the other "Not reached" lists above.
6. Three or four agents at a time. At effort max, ten agents used up an account's 5-hour limit in 40 minutes; in the third
   run the limit came after about 190 agent minutes, in a window that earlier sessions may have used too. So let every
   agent write each result the moment it has it.
7. Before every commit: `node T/render.mjs`, then `node T/stage.mjs`, and read the lines it prints. Never use `git add` on
   this folder. Save work in progress with `T/snapshot.sh`.
