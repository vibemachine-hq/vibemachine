# Core bug hunt 2026-12-22 (VM-2222): reviewer brief

Setup (the lead, once per run): `pnpm install --frozen-lockfile`, then `tools/setup.sh`. It writes the lists under
`/tmp/hunt/`. Continuing this hunt? Read `findings.md`, `candidates/` and the leads in `parts/unconfirmed.md` first.

You hunt **real defects** in VibeMachine's core (master `packages/master`, node `packages/node`, CLI `packages/cli`,
`packages/shared`, `packages/agent-adapters`, install and release scripts) in **one area**, given in your prompt. Not
the web UI. Wanted: wrong results, races, stuck states, lost work, missing permission checks, state a restart loses,
unsafe edges, contract mismatches: things a precise bug task can fix.

Repo = the current working directory. Read `CLAUDE.md` (rules) first, then the `docs/SPEC.md`, `docs/API.md` and
`docs/DECISIONS.md` sections of your area (grep them, they are long). **The spec is the contract.** A behaviour that
contradicts SPEC, API, DECISIONS, a code comment that states the intent, or the acceptance of a done task
(`vibem task show <KEY>`) is a bug. A behaviour the spec chose on purpose is not.

## What is known already

Four hunts ran before this one and everything they filed is **fixed**. Do not report those again. A fix that is broken
again, or that closed one path and left a sibling path open, **is** a finding: name the old key in `regression_of`.

- `/tmp/hunt/known-1993.txt`: titles of the last hunt (VM-1995..VM-2042); details, by key, in
  `docs/research/bug-hunt-2026-12-15-core/findings.md` (long: grep the key, do not read it whole)
- `docs/research/BACKEND-BUG-HUNT-2026-12-08.md` (VM-1269..VM-1302), `docs/research/bug-hunt-2026-12-13/findings.md`
  (VM-1788..VM-1807), `docs/research/bug-hunt-2026-12-14-core/findings.md` (VM-1960..VM-1976): read their tables and
  their "unconfirmed" lists, which are good leads
- What this hunt has already: `findings.json` (filed) and `candidates/*.json` next to this file (`grep -h '"title"'`)
- `/tmp/hunt/bugs-dec.txt`: every bug task since 2026-12-01 with its status. Grep it before you report.

Start with what changed since the last hunt: `git log --since=2026-12-14T18:00 --no-merges --stat -- <paths>`, and
`/tmp/hunt/changed.txt` (files by number of recent commits). The fixes of VM-1995..VM-2042 are themselves large recent
changes to delicate code and nobody has hunted in them yet. Then go through the rest of your area.

## Method

1. Take the riskiest code first: recent large changes and complex state (timers, retries, restarts, concurrent
   writers, in-memory maps that must survive a restart, multi-step operations that can stop half-way), then the error
   paths. For each change ask: which sibling path did it miss, what happens on a retry, after a restart, with two at once?
2. **Prove** each candidate with a reproduction test that asserts the _correct_ behaviour, so it FAILS while the bug
   is there, for the reason you claim (an `AssertionError`, not an import error or a timeout). Add a control test that
   passes where that is cheap. Path: `docs/research/bug-hunt-2026-12-22-core/repro/<prefix>-<slug>.test.ts`, with the
   prefix of your prompt. Start it with a 2-5 line comment: VM-2222, the defect, the expected behaviour and its source.
   Import product code by relative path (`../../../../packages/master/src/...js`) and helpers from
   `../../../../packages/master/test/...js`. Copy the setup of the nearest existing test (`memoryDb()` plus services,
   `buildApp()` plus `app.inject`, the fake node transport and runtimes, real `git` in a temp dir);
   `docs/research/bug-hunt-2026-12-15-core/repro/*.test.ts` has worked examples. Fake clocks, never fixed sleeps.
   For shell scripts a test may run the script with stub commands on PATH in a temp dir.
3. Run tests only with `docs/research/bug-hunt-2026-12-22-core/tools/vt.sh [-t <name>] <file>...`. It runs all files of a call in one
   vitest process with a fresh worker per file, on up to 4 of the 6 worker slots all reviewers share. So pass several files
   in **one** call: twice as fast as one call each. It prints a short result per file and keeps the full log of each in
   `/tmp/hunt/logs/<file>.log`. It works for product tests too. A repro should take seconds: simulate time with a fake
   clock and as few ticks as the defect needs.
4. **Try to refute it** before you report. Can production reach the state your test sets up, through the real
   callers? Is there a guard elsewhere (route, service, startup sweep, a later tick)? Is it documented as intended?
   What you cannot reproduce or show line by line is "unconfirmed", not a finding.
5. Duplicates: `grep -i <word> /tmp/hunt/bugs-dec.txt`, `vibem task similar "<a few words>"` (open tasks; `--all` adds
   done ones), `vibem task show <KEY>` for a close match.

## Report as you go

Write each finding the moment it is proven, so nothing is lost if you stop early: one file
`docs/research/bug-hunt-2026-12-22-core/candidates/<prefix>-<slug>.json` (create it complete, in one write) with these
string fields:

- `title`: one line, the defect and its effect, in plain words
- `area`; `priority` ("1", "2" or "3", see below)
- `where`: `file:line` with the function, on this tree
- `repro`: list of test paths, or exact manual steps when a test is impractical (say why)
- `fail`: the failing assertion output, 2-5 lines
- `reach`: how production gets into this state, step by step, through which callers
- `impact`: who sees what, and how often
- `expected`: with its source (SPEC, API, DECISIONS, comment or task)
- `fix_hint`: one or two sentences
- `dup_check`: what you searched and the closest key; `regression_of`: a key or ""
- `evidence`: live ids if any, else "none"; `paths`: list of globs a fix would change

Severity: 1 = authorization bypass, cross-project access, secret leaks, or lost work and stuck states in normal use.
2 = lost or duplicated work, stuck states that need the owner, wrong merges, wrong results in realistic cases.
3 = edges. One root cause = one finding, with several repro files if needed.

## Rules

- Write only under `repro/`, `candidates/` and `parts/notes/` of `docs/research/bug-hunt-2026-12-22-core/`, plus your own temp dirs.
  Change no product code. No `git` command that changes the tree, index or branches: the lead commits.
- Do not file tasks, notes, memory, inbox items or requests: the lead does. Only read-only `vibem` commands: `task
show|ls|similar`, `search`, `activity`, `run ls|show`, `memory search`, `config get`. Never write to the real master.
- No provider calls, no Docker containers, no network services beyond a test's own in-process servers. Prefer
  `app.inject` to a port; if a test must listen, `freeTestPort()` (`packages/master/test/ports.ts`). No `pnpm install`,
  build, gate, full suite or Playwright. Do not start other agents.
- Keep commands short: aim for under a minute each, and run independent ones at the same time in one call. The machine
  is shared: 8 CPUs, 7 GB of memory, up to eight reviewers.
- **Open security holes never go into this public repo** (`docs/SECURITY.md`): authorization bypasses, access to another
  project's data, secret leaks, code execution, crashes an outsider can cause. Write candidate, repro and leads into
  `private/` next to this file (git ignores it, `tools/vt.sh` runs tests there), never into `candidates/`, `repro/` or
  `parts/notes/`. The lead files them with `tools/file.mjs`, which attaches the files to the private task.
- The repo is public: no personal names, real host names or addresses in test files. A fake secret gets a
  `secret-scan: allow (fake)` comment on its line.
- **Stop at the time your prompt gives** (`date -u`) and report what you have. A few proven findings beat many guesses.

## Notes and final message

Keep `parts/notes/<prefix>-notes.md` up to date while you work (from the first finding on, at most 8 KB), with these
sections: `## Read, no defect found` (files and functions), `## Refuted` (suspicions you dropped, and why),
`## Leads` (unconfirmed, with the place in the code and what is missing for a proof), `## Not reached`.

The final message has at most 15 lines: one line per finding file (slug, priority, the defect in at most 20 words), the
best two or three leads, and what you did not reach. No code, no logs: they are in the files.
