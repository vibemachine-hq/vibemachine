## Next run

Run everything from the repo root; `T` stands for `docs/research/bug-hunt-2026-12-22-core/tools`.

1. `pnpm install --frozen-lockfile`, then `sh T/setup.sh` (writes the lists the briefs name to `/tmp/hunt/`).
2. Unpack the newest `hunt-snapshot-*.tgz` (artifact of VM-2222) into an empty folder and copy only the files that are
   missing here: git ignores `candidates/`, `private/` and the repros of what is not filed, and has the newer report.
3. Give the waiting candidates to second readers (`verifier-brief.md`), about
   ten each, `private/` first; one with a `reader_note` was started. Candidates that one task should fix get the same
   `group` and a `group_title`; `node T/file.mjs merge <new slug> "<title>" <slug>...` makes one of them.
4. File: `NO_RUN=1 node T/file.mjs check <slug>...` (the reader has just run the tests), then
   `node T/file.mjs file <slug>...`. Security holes first, then by priority. The guard allows 50 tasks per run; ask the
   controller early for more, the raise only works once a call was refused.
5. Then go on hunting (`reviewer-brief.md`): first the "Not reached" lists of `chan`, `nodb`, `apib`, `repo`, `prov` and
   `step` in `parts/notes/`, whose hunters were stopped early; then those of migrations, node service, CLI and updates;
   then placement and webhooks, whose hunters left no list of what they read. Leads worth a test first: branches past the
   tenth page look deleted (`integrations/git-poll.ts`), tag lists without paging (`registry/catalog.ts`).
6. Five or six agents at a time worked at effort xhigh without a usage limit in the fifth run (about 90 agent minutes in
   all). At effort max, ten agents used up an account's 5-hour limit in 40 minutes. Every agent writes each result at once.
7. Watch the lead's context: the platform asks a run to end at 300k tokens. The fifth run was there after 20 minutes with
   50 tasks filed, mostly by reading candidates and code itself: give second reads to agents and print only
   slug, verdict, priority and title.
8. A turn that ends while agents work is held for ten minutes only: keep working, or wait in short steps.
9. `tools/vt.sh` runs all files of a call in one vitest process: 60 repros take about 66 s (133 s before).
10. Before every commit: `node T/render.mjs`, then `node T/stage.mjs`, and read the lines it prints. Never use `git add`
    on this folder. Save work in progress with `T/snapshot.sh`.
