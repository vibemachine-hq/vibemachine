## If the hunt goes on

The sixth run found new defects as fast as the runs before it, so the core still has more. Another round finds more of the
same kind; fixing the open list first is worth more, because several findings share code.

Run everything from the repo root; `T` stands for `docs/research/bug-hunt-2026-12-22-core/tools`.

1. `pnpm install --frozen-lockfile`, then `sh T/setup.sh` (writes the lists the briefs name to `/tmp/hunt/`).
2. Unpack the newest `hunt-snapshot-*.tgz` (artifact of VM-2222) into an empty folder and copy only the files that are
   missing here: git ignores `candidates/`, `private/` and the repros of what is not filed, and has the newer report.
3. Where to look: the third row of the table under "Coverage", then the "Leads" and "Not reached" sections in
   `parts/notes/` of `salv`, `plcx`, `apix` and `auth`.
4. Second reads go to agents (`verifier-brief.md`), about ten candidates each. Small defects of one component become one
   task: `node T/file.mjs merge <new slug> "<title>" <slug>...`.
5. File: `NO_RUN=1 node T/file.mjs check <slug>...`, then `node T/file.mjs file <slug>...`. The guard allows 50 tasks per
   run; a raise works only after a call was refused.
6. Six to eight agents at a time worked at effort xhigh without a usage limit in the sixth run. At effort max, ten agents
   used up an account's 5-hour limit in 40 minutes. Every agent writes each result at once.
7. Watch the lead's context: the platform asks a run to end at 300k tokens. Print only slug, verdict, priority and title.
8. Before every commit: `node T/render.mjs`, `node T/stage.mjs`, `node T/leak.mjs` (it names new public texts that mention a
   private security task). Never use `git add` on this folder. Save work in progress with `T/snapshot.sh`.
