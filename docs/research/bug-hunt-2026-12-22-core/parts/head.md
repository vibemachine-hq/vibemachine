# Core bug hunt, 22 December 2026 (VM-2222)

Status: **not finished**. The first run stopped early on the platform's context limit; the next run continues from here.
**{{COUNT}} findings are filed** ({{P1}} P1, {{P2}} P2, {{P3}} P3) as bug tasks in M30 with the label `bug-hunt`, **all in the backlog**: the
owner reviews the list before any of them becomes ready (decision of 2026-12-22). **{{CANDIDATES}} more are proven by a failing test
but not yet read a second time or filed** (table "Proven candidates"). No product code was changed.

## Method

- Tree: develop `7355a4834`. Ten reviewer agents, one area each, worked from `reviewer-brief.md`: accounts and limits,
  the node runtime, install and release scripts, the scheduler, the run lifecycle, git, pipelines and integrations,
  rights, config and data, the CLI with the node service. They were stopped after at most 14 minutes of a planned
  two hours, so no area is covered completely.
- A candidate counts as proven only with a test in `repro/` that asserts the correct behaviour and fails on its own
  assertion; `tools/file.mjs check <slug>` runs it again and lists similar tasks.
- The reproduction tests of the last round (VM-1993) were run again on this tree: no fixed finding has come back in
  them. The ones that still fail are its unconfirmed suspicions and five tests whose setup the fixes made out of date.
