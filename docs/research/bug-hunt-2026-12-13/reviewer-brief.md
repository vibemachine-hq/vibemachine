# Bug hunt 2026-12-13 (VM-1721): reviewer brief

You hunt **real defects** in VibeMachine's backend (master `packages/master`, node `packages/node`, CLI
`packages/cli`, shared schemas `packages/shared`) in one area. Not the UI. Wanted: wrong results, races, stuck states,
leaks, unsafe edges, missing permission checks, CLI/API contract mismatches — things a precise bug task can fix.
The previous hunt (2026-12-08, `docs/research/BACKEND-BUG-HUNT-2026-12-08.md`) found 33; read its table so you do not
report them again, and favour code changed since then (`git log --since=2026-12-08 --stat -- <paths>`): the
work-cycle v2 changes (per-task merge at review, `workflow.mode`, parallel dev runs), settings v2, CI follow-ups,
setup-failure retries, clone stalls.

Repo = the current working directory. Read `CLAUDE.md` first (rules), then the `docs/SPEC.md` / `docs/API.md` /
`docs/DECISIONS.md` sections of your area: **the spec is the contract** — a behaviour that contradicts
SPEC/API/DECISIONS or the acceptance of a done task (`vibem task show <KEY>`) is a bug; a behaviour the spec chose on
purpose is not.

## Method

1. Start with the riskiest code: recent large changes, complex state (timers, retries, restarts, concurrent writers,
   per-task merges), error paths.
2. For each candidate, **prove it**: write a reproduction test that asserts the *correct* behaviour and therefore
   FAILS while the bug is there. Put it at `docs/research/bug-hunt-2026-12-13/repro/<area>-<slug>.test.ts` (the only
   place you may write; import product code with relative paths like `../../../../packages/master/src/...js` and
   helpers from `../../../../packages/master/test/...js`; copy the setup of the nearest existing test, e.g.
   `packages/master/test/ci-follow-ups.test.ts` uses `memoryDb()` + services, others `buildApp`). Run it alone, in the
   foreground:
   `VIBEM_TEST_WORKERS=1 timeout 300 npx vitest run -c docs/research/bug-hunt-2026-12-13/vitest.config.ts docs/research/bug-hunt-2026-12-13/repro/<file>`
   Where a test is impractical (needs Docker, a real node, timing), give exact manual steps and the code path instead
   and say so. A candidate you could not reproduce or confirm in code is "unconfirmed", not a finding.
3. Check duplicates: `vibem task similar "<a few words>"` (open tasks) and `vibem task ls --filter type=bug --search
   "<words>"` or similar read-only commands for done ones — an open match is reported as "duplicate of VM-x" with
   the new evidence, not as a new finding. A done task whose bug is back is a finding ("regression of VM-x").

## Rules

- Change nothing outside `docs/research/bug-hunt-2026-12-13/repro/`. No commits (the lead commits). Do not file
  tasks, notes, memory or inbox items (the lead does). Read-only `vibem` commands only.
- No Docker containers, no real AI provider calls, no network services outside the test's own in-process servers
  (ports 3101–3119 only if a test listens; others use them in parallel — prefer no listening port). One test command
  at a time, `VIBEM_TEST_WORKERS=1`, with `timeout`. Never `pnpm install`, a build, `scripts/gate.sh`, the full suite
  or e2e. Five reviewers share a 7 GB machine.
- Security findings (authz bypass, path traversal, secret leaks into logs/events/artifacts/API answers) are P1.
  Stuck states, lost work, wrong results: P2. Edges: P3.
- Budget: about 75 minutes of work. Stop then and report what you have; 3–6 proven findings beat 15 guesses.
- No personal names, real host names or real addresses in test files (public repo). Fake secrets get a
  `secret-scan: allow (fake)` comment on their line.

## Final message (your only output the lead sees)

For each **finding** (proven):
- `title` — one line, the defect and its effect
- `area`, `priority` (1/2/3 as above)
- `where` — `file:line` on this tree (and the function)
- `repro` — the repro test path and its failing assertion output (2–5 lines), or exact manual steps
- `impact` — who sees what, how often
- `expected` — cite SPEC/API/DECISIONS/a done task's acceptance where possible
- `fix_hint` — one or two sentences
- `dup_check` — what `vibem task similar` returned (closest key)

Then **unconfirmed** candidates (one line each with why unconfirmed), **duplicates** of open tasks found (key + new
evidence), and **coverage**: what you reviewed (files/functions), what you tried, what you did not get to and why.
