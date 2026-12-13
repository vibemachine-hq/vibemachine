# Onboarding audit 2026-12-13 (VM-1749)

A new user's path from a fresh Linux machine to the first run, walked on a throwaway test machine (Debian 12, amd64,
3 GB memory cap, systemd, its own Docker) with a real browser (Chromium driven by Playwright inside the machine,
1440 × 900 and 390 × 844). Both install kinds the README offers were walked:

- **Native** (the README's recommended line, `install.sh --native`): the released `v0.5.1` (what "latest" installs
  today) and the nightly `0.5.2-nightly.20261213` (main, with the guided first run of VM-1657 and the installer
  output of VM-1658).
- **Docker Compose** (`install.sh`): the nightly, after replacing Debian's Docker 20.10 with Docker CE.

What could not be walked here: signing in to a real Claude or Codex account (the owner's credentials and limits), so
the first run itself and its review were not reached; a GitHub provider with a real token. Both are listed under
"Left for the owner" with the steps.

## Path and timings

| Step | Native v0.5.1 | Native nightly | Compose nightly |
| --- | --- | --- | --- |
| Install one-liner | 18 s | 16 s | refused on Docker 20.10; 8–14 s on Docker CE (+ 27 s run image pull, 1.07 GB, + master image) |
| Installer output | `Open http://<this machine>:3100` placeholder, code only in the journal | URL and code printed, but the **docker0 address** | URL (default-route address) and code printed |
| Setup code → password → tools → git → signed in | ≈ 5 s of clicks | ≈ 6 s | ≈ 6 s |
| Guided steps (AI account, first project) | none (not in v0.5.1) | steps 5–6 + dashboard checklist | same |
| Health on the first dashboard | **urgent: Git provider builtin failed** (`spawn git ENOENT`), Backups warning | same | Backups warning, OS updates |
| Tool preinstall (claude, codex, playwright…) | — | **deferred: no run image**, reported as succeeded | ≈ 2 min in the background |
| Claude "Log in here" to the sign-in link | — | **fails** (`No such image: vibemachine-run:latest`, then `claude: not found`); 6 s after the fixes below | 6 s |
| Codex device login to the code | — | 6 s | 6 s |
| First project (new / existing public repo) | — | **503 `git init failed: spawn git ENOENT`**; 4 s once git is installed | 4 s (existing repo + sample task) |
| First task | — | board → + Task (dialog with 14 fields) | sample task from step 6 |
| First run starts | — | **refused with only a Codex account**: `no usable claude account (no claude account for dev runs)` | not reached (no signed-in account) |
| Second node joins (Nodes › Add node › Manual) | — | — | 9 s install, ready on the Nodes page within 15 s |

Native-install fixes applied by hand to continue the walk (each is a gap below): `VIBEM_RUN_IMAGE` set to the release's
GHCR run image in `/etc/vibemachine/vibemachine.env`, a master restart (to re-run the tool preinstall once the image was
there), `apt-get install git`.

## Gaps

Severity: **blocker** = a new user cannot reach a first run without reading logs or source; **major** = wrong or
misleading; **minor** = confusing wording or an extra decision.

### Blockers

1. **Native install without a run image.** (VM-1848) The native installer writes no `VIBEM_RUN_IMAGE`, so the master+node falls
   back to a local `vibemachine-run:latest` that never exists. Claude "Log in here" answers 502 with
   `POST /containers/create: No such image: vibemachine-run:latest`, the package sync fails, the tool preinstall defers
   every tool, and runs cannot start. Compose installs set it (`docker-compose.release.yml`). Screenshot: none (the
   dialog shows the raw error line quoted).
2. **Native install without git.** (VM-1849) Debian/Ubuntu minimal installs have no `git`; the installer neither installs nor
   checks it. The first dashboard shows an urgent "Self-test: Git provider builtin failed" (`spawn git ENOENT`) and
   creating a project fails with "Git provider: git init failed: spawn git ENOENT."
   ![](04-dashboard-checklist-git-failed-1440.png) ![](06-new-project-git-enoent-1440.png)
3. **A Codex-only owner gets no runs.** (VM-1850) Dev runs want a Claude account by default; with only a Codex account the board
   says "Runs cannot start: no node can take the run: tm-…: no usable claude account (no claude account for dev runs)"
   while the dashboard checklist offers "Start the first run". The wizard says "a Claude or Codex subscription".
   ![](08-runs-cannot-start-claude-1440.png) ![](09-dashboard-390.png)

### Major

4. **Tool preinstall gives up silently.** (VM-1851) Without a run image the `tool_preinstall` job ends `succeeded` with every
   tool `deferred: no run image yet` and is not retried when the image arrives; "Log in here" then fails with
   `Claude setup-token ended without a sign-in URL: sh: 1: exec: claude: not found | vibem: pids: peak=6 limit=256
   refused=0.` Runs install a missing provider CLI on first use; the login does not.
5. **Native installer prints the Docker bridge address.** (VM-1852) `images/native/install.sh` takes the first `hostname -I`
   entry, which was docker0 (`172.18.0.1`) on a machine with Docker; the compose `install.sh` already uses the default
   route's source address (VM-1396).
6. **Raw errors in the account dialog.** (VM-1853) Docker API paths, shell errors and a pids counter line are shown as the
   message (items 1 and 4); no fix is named.
7. **Day-one noise.** (VM-1854) Within minutes of setup the inbox gets "Backups: warning — no backup in … yet" (both install
   kinds), "Morning digest: quiet night" (4 min after setup) and an OS updates item. A new user's first "Needs you"
   is about things they cannot have done yet. ![](14-inbox-day-one-1440.png)
8. **"Add an AI account" ticks too early.** (VM-1855) Codex "Add and log in" creates the account before the device login is
   confirmed; the checklist marks the step done, the activity says "integration codex-main is ok" and the Accounts card
   says "unknown". The wizard's step 5 also shows "(done)" after Skip.

### Minor

9. **Compose installer on an old Docker:** (VM-1856) "Docker 20.10.24+dfsg1 is too old: 23 or newer is needed" with no next
   step (Debian 12's own `docker.io` is 20.10; INSTALL.md says the installer prints how).
10. **Setup code page:** (VM-1857) shows both the Compose and the native command (the master knows which it is), the Compose one
    without `cd /opt/vibemachine`, and the native one greps a JSON log line
    (`{"level":40,…,"msg":"first-run setup pending: setup code …"}`). ![](01-setup-code-1440.png)
11. **Setup wizard:** (VM-1858) a reload before step 4 starts again at the setup code (steps 1–3 are client-side only); the git
    step has no GitHub (Integrations does) and shows the raw `VIBEM_GIT_PROVIDER=builtin`; the tools step asks a new
    user to choose among 30+ tools (≈ 1.6 GB per node). ![](02-tools-1440.png) ![](03-git-defaults-1440.png)
12. **Dashboard "Create a project — New, or an existing repository"** (VM-1859) opens a dialog with name and template only; the
    existing-repository form is only in the wizard's step 6. ![](11-wizard-first-project-existing-1440.png)
13. **New task dialog for a first task:** (VM-1860 (fields: VM-1779)) 14 fields (type, mode, paths, depends on, parent, owner review…); the Paths
    placeholder is VibeMachine's own `packages/web/src/pages/**`. ![](07-new-task-1440.png) ![](10-new-task-390.png)
14. **Add a git integration:** (VM-1861) preselects Codeberg; lists both "GitHub.com" and "GitHub" without saying which is which;
    the poll field shows the raw key `integrations.poll_seconds`; no link to create a token with the needed scopes;
    the "Test a remote" credential list offers `VIBEM_VAPID_KEYS` (the web push key). ![](13-add-git-integration-1440.png)
15. **Notifications:** (VM-1862) "Add a Email integration"; web push is impossible over plain HTTP on a LAN address and the page
    does not say how to get HTTPS.
16. **Add node** (VM-1863) recommends "Autonomous", which needs a working agent account; the manual line works (9 s) but sits
    behind a second tab. ![](12-add-node-1440.png)

What worked well: the setup code card, the browser time zone and UI address prefilled at setup, the account choice
dialog (clear options and descriptions), the Codex device login, the wizard's first-project step with a sample task,
and the manual node join (one line, pinned CA, ready in seconds). Both phone layouts of the wizard and the dashboard
are usable. ![](05-account-dialog-1440.png) ![](01-setup-code-390.png)

The released v0.5.1, which the README's "latest" line installs, has none of the guided first run and prints a
placeholder address: until a release carries them, every new user gets the older path.

## Left for the owner

On a fresh compose install of this nightly (or later): sign in with a Claude subscription through "Log in here", let
the sample task's first dev run finish, and time it from "Create project and finish" to the task in review; repeat with
only a Codex account once gap 3 is fixed; add a GitHub provider with a fine-grained token and create a project on it.

## Proposal: install to first run in about 5 minutes

Target for a new user on one Linux machine with nothing but `curl`:

1. **Install (≈ 1 min).** The README offers one line. The installer checks and installs what runs need (Docker
   Engine for runs, git), sets the run image of its release, pre-pulls it in the background, and prints the address
   other machines reach and the setup code. Old Docker: it says the exact command to upgrade.
2. **Open the address → one wizard, five screens, each skippable with a default.**
   1. *Setup code and password* on one screen (the master shows only its own install kind's command; the log line is
      plain text).
   2. *AI account*: Claude "Log in here" or Codex device login first, API keys under "Other ways". The step completes
      only when the login is confirmed. The CLI installs on demand.
   3. *First project*: "From a description" (the controller plans it), "New empty", or "Existing repository" (URL,
      optional credential; GitHub/Gitea tokens offered here when the URL is on such a host). The built-in git server is
      the silent default; no provider choice up front.
   4. *First task*: a one-line title (the sample task prefilled), nothing else.
   5. *Ready check*: account signed in, node ready, run image present, git working, tools installing — each with a fix
      button; "Start the first run" starts it at once (not on the next scheduler pass).
3. **Deferred to later, with defaults:** tools (Recommended, installed in the background), notifications (suggested
   after the first run ends: "Get told when runs need you"), more nodes (Nodes page), git providers (Integrations),
   backups (first scheduled backup instead of a warning on day one), digest (from day two).
4. **Dashboard checklist** mirrors the five steps and disappears after the first run reaches review.

The implementation is VM-1750 (waits for this proposal's approval); the gaps above are filed as separate tasks in
M33 (VM-1848..VM-1863) so the fixes that do not depend on the new wizard (installers, run image, git, provider fallback, raw errors) land
first.
