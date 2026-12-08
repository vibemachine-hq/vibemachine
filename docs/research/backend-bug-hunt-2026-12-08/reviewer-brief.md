# Backend bug hunt (VM-1223): reviewer brief

You hunt **real defects** in VibeMachine's backend (master `packages/master`, node `packages/node`, CLI
`packages/cli`, shared schemas `packages/shared`) in one area. Not the UI. Wanted: wrong results, races, leaks,
unsafe edges, missing permission checks — things a precise bug task can fix. Examples of the kind wanted (read them
with `vibem task show <KEY>`): VM-1163 (account usage counter wiped at a window re-cut), VM-1074 (runs ask about
already-answered inbox items), VM-984 (migrate on a missing DB).

Repo = the current working directory (branch of this run; `main` = `origin/main`). Read `CLAUDE.md` first (rules),
then `docs/SPEC.md` / `docs/API.md` / `docs/DECISIONS.md` sections of your area: **the spec is the contract** — a
behaviour that contradicts SPEC/API/DECISIONS or an acceptance in a done task is a bug; a behaviour the spec chose on
purpose is not.

## Method

1. Start with the riskiest code: recent large changes (`git log --since=2026-12-01 --stat -- <paths>`), files with many
   open bugs (`vibem task ls --open --filter type=bug`), complex state (timers, retries, restarts, concurrent writers).
2. For each candidate, **prove it**: write a reproduction test that asserts the *correct* behaviour and therefore
   FAILS while the bug is there. Put it at `docs/research/backend-bug-hunt-2026-12-08/repro/<area>-<slug>.test.ts`
   (the only place you may write; import product code with relative paths like
   `../../../../packages/master/src/...js` and helpers from `../../../../packages/master/test/...js`; copy the setup of
   the nearest existing test, e.g. `packages/master/test/chat-requests.test.ts` uses `buildApp` + `memoryDb()`).
   Run it alone, in the foreground:
   `VIBEM_TEST_WORKERS=1 timeout 300 npx vitest run -c docs/research/backend-bug-hunt-2026-12-08/vitest.config.ts docs/research/backend-bug-hunt-2026-12-08/repro/<file>`
   Where a test is impractical (needs Docker, a real node, timing), give exact manual steps and the code path instead
   and say so. A candidate you could not reproduce or confirm in code is reported as "unconfirmed", not as a finding.
3. Check duplicates: `vibem task similar "<a few words>"` and `vibem task ls --open --filter type=bug` — a match
   means you report it as "duplicate of VM-x" (with any new evidence), not as a new finding.

## Rules

- Change nothing outside `docs/research/backend-bug-hunt-2026-12-08/repro/`. No commits (the lead commits). Do not
  file tasks, notes or inbox items (the lead does). Read-only `vibem` commands only.
- No Docker containers, no real AI provider calls, no network services outside the test's own in-process servers
  (ports 3101–3119 only if a test listens). One test command at a time, `VIBEM_TEST_WORKERS=1`, with `timeout`.
- Do not run the full suite, `scripts/gate.sh` or e2e. Other reviewers work in parallel on other areas: keep your
  repro file names prefixed with your area.
- Security findings (authz bypass, path traversal, SSRF, secret leaks into logs/events/artifacts/API answers) are P1.
- Budget: about 70 minutes. Stop then and report what you have; quality over quantity (3–6 proven findings are better
  than 15 guesses).
- No personal names or real host names in test files (public repo).

## Final message (your only output the lead sees)

For each **finding** (proven):
- `title` — one line, the defect and its effect
- `area`, `priority` (1 = security/data loss, 2 = wrong results/stuck state, 3 = edge), `milestone` (pick from:
  M5 controllers/chats, M7 cluster/nodes, M8 migration/operations/DB, M11 run modes, M12 quality, M13 integrations
  core, M15 git integrations, M19 pipelines, M20 secret managers, M21 inbox, M22 usage/cost)
- `where` — `file:line` on this tree (and the function)
- `repro` — the repro test path and its failing assertion output (2–5 lines), or exact manual steps
- `impact` — who sees what, how often
- `expected` — cite SPEC/API/DECISIONS/a done task's acceptance where possible
- `fix_hint` — one or two sentences
- `dup_check` — what `vibem task similar` returned (closest key)

Then **unconfirmed** candidates (one line each with why unconfirmed), **duplicates** of open tasks found (key + new
evidence), and **coverage**: what you reviewed (files/functions), what you tried, what you did not get to and why.
