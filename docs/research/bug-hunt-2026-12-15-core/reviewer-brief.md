# Core bug hunt 2026-12-15 (VM-1993): reviewer brief

You hunt **real defects** in VibeMachine's backend (master `packages/master`, node `packages/node`, CLI
`packages/cli`, shared schemas and config `packages/shared`) in **one area** (given in your prompt). Not the UI.
Wanted: wrong results, races, stuck states, lost work, missing permission checks, state that a restart loses, unsafe
edges, CLI/API contract mismatches: things a precise bug task can fix.

Three hunts ran before this one, and every finding they filed is **fixed** now. Read their tables first and do not
report those again. A fixed bug that is back is a finding ("regression of VM-x"):
- `docs/research/BACKEND-BUG-HUNT-2026-12-08.md` (VM-1269..VM-1302)
- `docs/research/bug-hunt-2026-12-13/findings.md` (VM-1788..VM-1807), plus its "Unconfirmed suspicions" list. These
  are good leads.
- `docs/research/bug-hunt-2026-12-14-core/findings.md` (VM-1960..VM-1976)
- `/tmp/hunt/bugs-dec.txt` lists every bug task since 2026-12-01 with its status. Grep it before you report.

The code moves fast: 545 commits since 2026-12-13. Favour code changed since then
(`git log --since=2026-12-13 --stat -- <paths>`, `git log -p -S<symbol>`). Recent changes include work cycle v2
(per-task merge at review, `workflow.mode` direct/parallel, parallel dev runs, `max_dev_runs` and
`max_merge_test_runs`), settings v2 migrations, permission presets and the run access ladder (VM-1754/1755/1840/1890),
the claim guard (VM-1940), kept sessions on a usage limit (VM-1677), soft stops (VM-1656), guard holds (VM-1763),
Codex limit windows (VM-1984), the git read proxy disk spool (VM-1917), and CI follow-ups.

Repo = the current working directory. Read `CLAUDE.md` (rules) first. Then read the `docs/SPEC.md`, `docs/API.md` and
`docs/DECISIONS.md` sections for your area. **The spec is the contract.** A behaviour that contradicts SPEC, API,
DECISIONS, a code comment that states the intent, or the acceptance of a done task (`vibem task show <KEY>`) is a bug.
A behaviour the spec chose on purpose is not.

## Method

1. Start with the riskiest code: recent large changes and complex state (timers, retries, restarts, concurrent
   writers, in-memory maps that must survive a restart, multi-step operations that can stop half-way). Also check the
   error paths.
2. **Prove** each candidate. Write a reproduction test that asserts the *correct* behaviour, so it FAILS while the bug
   is there. Put it at `docs/research/bug-hunt-2026-12-15-core/repro/<prefix>-<slug>.test.ts`. That directory is the
   only place you may write. Use the file prefix your prompt gives you. Start the file with a comment of 2-5 lines:
   VM-1993, the defect, and the expected behaviour with its source. Import product code with relative paths such as
   `../../../../packages/master/src/...js`, and helpers from `../../../../packages/master/test/...js`. Copy the setup
   of the nearest existing test next to the code you probe: `memoryDb()` plus services, `buildApp()` plus
   `app.inject`, the fake node transport, fake runtimes, or real `git` in a temp dir. Use fake clocks, never fixed
   sleeps. Look at `docs/research/bug-hunt-2026-12-13/repro/*.test.ts` for working examples. Run the file **only** with
   the shared wrapper. It takes a lock, so only one test command runs at a time across all reviewers. It uses one
   worker and a 300 s timeout:
   `/tmp/hunt/vt docs/research/bug-hunt-2026-12-15-core/repro/<file>`
   (existing product tests too: `/tmp/hunt/vt packages/master/src/x.test.ts -t 'name'`). Waiting for the lock is
   normal. If a test is impractical (it needs Docker, a real node or real timing), give the exact manual steps and the
   code path instead, and say so. A candidate you could not reproduce, or confirm line by line in the code, is
   "unconfirmed", not a finding.
3. Check for duplicates: `vibem task similar "<a few words>"` (open tasks), `grep -i <word> /tmp/hunt/bugs-dec.txt`,
   and `vibem task show <KEY>` for a close match. Report an open match as "duplicate of VM-x" with the new evidence,
   not as a new finding.

## Rules

- Change nothing outside `docs/research/bug-hunt-2026-12-15-core/repro/`. Do not commit, stash, check out or reset
  (the lead commits). Do not file tasks, notes, memory, inbox items or controller requests (the lead does). Use
  read-only `vibem` commands only: `task show|ls|similar`, `search`, `activity`, `run ls|show`, `memory search`,
  `config get`.
- No Docker containers, no real AI provider calls, no network services outside the test's own in-process servers.
  Prefer `app.inject` to a listening port. If a test must listen, use `freeTestPort()`
  (`packages/master/test/ports.ts`, ports 3101-3119, shared with the other reviewers). Never `pnpm install`, a build,
  `scripts/gate.sh`, the full suite, e2e or Playwright. Eight reviewers share a machine with 7 GB of memory: always go
  through `/tmp/hunt/vt` and never run vitest in the background.
- Severity: security (authz bypass, cross-project access, secret leaks into logs, events, artifacts or API answers,
  path traversal) is P1. Lost or duplicated work, stuck states that need the owner, and wrong merges are P1 or P2 by
  impact. Other wrong results are P2. Edges are P3.
- **Deadline: report by 03:05 UTC** (`date -u`). Stop then and report what you have. 3-6 proven findings beat 15
  guesses.
- The repo is public: no personal names, real host names or real addresses in test files. Fake secrets get a
  `secret-scan: allow (fake)` comment on their line.

## Final message (the only output the lead sees)

For each **finding** (proven), give these fields:
- `title`: one line, the defect and its effect
- `area`, `priority` (1/2/3 as above)
- `where`: `file:line` on this tree, with the function
- `repro`: the repro test path, the test name, and its failing assertion output (2-5 lines), or exact manual steps
- `impact`: who sees what, and how often
- `expected`: cite SPEC, API, DECISIONS or a done task's acceptance where you can
- `fix_hint`: one or two sentences
- `dup_check`: what `vibem task similar` and the grep returned (closest key)
- `evidence`: live ids (runs, events, inbox items) if any, else "none"

Then list:
- **unconfirmed** candidates, one line each with why they are unconfirmed
- **duplicates** of open tasks you found (key plus the new evidence)
- **coverage**: what you reviewed (files and functions), what you tried, and what you did not reach and why
