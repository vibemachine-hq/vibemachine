# Core bug hunt, 22 December 2026 (VM-2222)

Status: six runs. The first two ended on the platform's context limit, the third on the owner's
decision of 2026-12-22 (the hunt had used up two account limits; effort xhigh instead of max from then on), the fourth
and the fifth early, on the platform's context warning. **{{COUNT}} findings are filed** ({{P1}} P1, {{P2}} P2, {{P3}} P3) as bug tasks in M30 with the label `bug-hunt`,
**all in the backlog**: the owner reviews the list before any of them becomes ready (decision of 2026-12-22).
{{CANDIDATES}} more candidates have a reproduction test and wait for their second read. No product code was changed.

This repo is public, so open security holes appear here by task key only. Their details are in the tasks.

## Method

- Tree: develop `7355a4834`. Reviewer agents worked from `reviewer-brief.md`, one area each. First run: accounts and
  limits, the node runtime, install and release scripts, the scheduler, the run lifecycle, git, pipelines and
  integrations, rights, config and data, the CLI. Second run: restarts and reconnects, the node's containers and
  workspace, pipeline targets with registry and MCP, placement, webhooks with provider sync and the git proxy, models
  and usage. Third run: rights and answers of the API, controller chats with follow-ups and the inbox, migrations with
  backups, retention and memory, the master's node service, the second part of the CLI, updates with the native install
  and the release scripts. Fourth run (develop `2d6cfa8ee`): mostly second reads, and the lead's own reading of release
  workflows, node service and self-test. Fifth run (develop `46260584b`): the second read of all candidates left, then
  notifications with registry adapters and CI, the node's host runtime and disk code, live events and proxies, the data
  layer with schedules, hosted git providers and trackers, pipelines at a restart. Sixth run (develop `dfdb33dae`): the
  nine candidates left, then every core source file that no earlier hunter had named (237 files, 34,600 lines), the
  fixes of 22 December, and the "Not reached" lists.
- A finding is filed only after a second reader, who did not write it, tried to refute it (`verifier-brief.md`), and only
  with a test that asserts the correct behaviour and fails on its own assertion. Exceptions: the first six (VM-2226 to
  VM-2231) and VM-2239 were checked by the lead of their run.
- No fixed finding of the earlier rounds has come back in their own reproduction tests (VM-1721, VM-1958, VM-1993). The
  VM-1993 ones that still fail are its suspicions and five tests whose setup the fixes made out of date.
