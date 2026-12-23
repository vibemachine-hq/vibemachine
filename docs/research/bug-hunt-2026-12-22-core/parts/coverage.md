## Coverage

The lists of what was read are the reviewers' own, per area in `parts/notes/<area>-notes.md`; what they found sound comes
from reading only unless they name a test. All suspicions of VM-1993 have a verdict (table above).

- **Runs one to five** went by area. Nearly every hunter was stopped early by a context or usage limit, so their notes end
  with a list of what they did not reach.
- **The sixth run** went by file: a script looked up which core source files (`packages/{master,node,cli,shared,agent-adapters}/src`,
  `scripts`, `install.sh`, `images`, `.github`) no note, finding or test of the hunt named. That were 237 files with 34,600
  lines of 978 files with 285,000 lines. Hunters read them, then worked on the older "Not reached" lists. Now every one is
  named, apart from two issue templates and files that only re-export others.
- A named file was opened by at least one hunter. That does not mean that every function in it was checked: the largest
  ones were read in parts by several hunters.

| Part of the core | State after six runs |
| --- | --- |
| Config, database maintenance, secrets, tokens, budgets and usage, placement and limits, git and registry adapters, trackers | read in full or nearly so |
| Scheduler, run lifecycle, merges, pipelines, webhooks, follow-ups and inbox, controller chats, memory, CLI, install and release scripts | main paths read, error paths and rare options in part |
| `app.ts` (wiring, shutdown order), the first half of the node's `agent.ts` and most of its `runs.ts`, `host/runtime.ts`, a full disk while a workspace is prepared, tasks moved between lanes or milestones, `prompts/harness.ts`, the Kubernetes and Portainer steps | read in part only, the best place for another round |
| Real macOS, real provider answers, a scheduler pass with five parallel dev runs and all limits together | not tested: stand-ins or reading only |

**The probes of VM-1958** (`docs/research/bug-hunt-2026-12-14-core/repro.patch`, a passing probe reproduces the defect)
ran on this tree in the second run: 14 of 16 no longer reproduce. The other two pass by design: `L1` tests the pure tag
calculation while VM-1964 fixed the race in the claim step, and `N1` expects the command to end behind a stalled reader,
which is right since VM-1673 keeps the output of host runs in files instead of memory.
