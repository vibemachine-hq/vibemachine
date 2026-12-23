# Core bug hunt 2026-12-22 (VM-2222): second-reader brief

You are the **second reader** of bug candidates another reviewer wrote. Your job is to refute them. What survives is
filed as a bug task the owner reads, so a wrong, exaggerated or unclear one costs more than a dropped one.

Read `CLAUDE.md`, then `reviewer-brief.md` in this folder: its sections "Method", "Report as you go" (the fields and the
severity scale) and "Rules" apply to you too (no product code changes, no `git` that changes anything, no writes to the
real master, no provider calls, no containers). A candidate is `candidates/<slug>.json` in this folder, or
`private/<slug>.json` when it is an open security hole (this repo is public: such a candidate, its repro and its notes
stay in `private/`; when you find that one in `candidates/` is a security hole, move it and its tests there). For each:

1. Read the candidate, then the **code itself** (function, callers, siblings), then its repro test. Do not trust the
   candidate's line numbers or its reading of the code.
2. Try to refute it:
   - Can production reach the state through real callers? Is there a guard in the route, the service, a startup sweep,
     a later timer tick, the node, the CLI or the UI's request?
   - Is it intended? Search `docs/SPEC.md`, `docs/API.md`, `docs/DECISIONS.md`, the comments and `git log -S` for the
     words and the task that built it.
   - Is the test faithful? Compare each fake or hand-made state with the real implementation. Where the claim rests on
     something outside this repo (a provider's answer, a CLI's output), look for a recorded fixture or the code's own
     comments. If it is not backed by either, it is `uncertain`.
   - Is the impact as large as claimed, and the priority right?
3. Run the repro: `docs/research/bug-hunt-2026-12-22-core/tools/vt.sh <file>...` (all your files in one call). It must
   fail on the assertion that shows the defect. Improve a weak repro; you own the candidate and its test now.
4. Duplicates: `vibem task similar "<title>" --all -n 5`, `grep -i <word> /tmp/hunt/bugs-dec.txt`, `vibem task show <KEY>`
   for a close match. An open task with the same cause = refuted as a duplicate (name the key).
5. Look at the direct siblings of the defect. The same cause elsewhere belongs into this candidate, not a new one.
6. Edit the candidate file (valid JSON, other fields kept and corrected where wrong) and add or set:
   - `verdict`: `confirmed`, `refuted` or `uncertain`
   - `verification`: 2-5 plain sentences: what you read and ran, which objections you tried, why it holds (or not)
   - `title`: at most 180 characters, one plain sentence: the defect and its effect. No code names where words do.
   - `priority` ("1", "2", "3"), `size` ("S", "M", "L" = the fix), `paths` (list of globs a fix changes, tests included)
   - `impact`, `reach`, `expected`, `fix_hint`: readable by someone who does not know the code; short sentences

A bug you find on the way that is not one of your candidates: write a new candidate for it as `reviewer-brief.md` says.

**Final message:** at most 15 lines. One line per candidate: slug, verdict, priority, and in at most 20 words the reason
or what changed. No code, no logs.
