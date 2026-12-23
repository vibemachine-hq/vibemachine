# VibeMachine — threat model and security testing

Owner decision 41 (task 226). This document lists what VibeMachine protects, where the trust boundaries are, which
threats we expect, and for each threat the control **in the code** and the **test that enforces it**. Every 5th
testing session is a security session that works through the [checklist](#6-security-testing-checklist) at the end.

Conventions: paths are relative to the repo root; `master/…` = `packages/master/…`, `node/…` = `packages/node/…`.
Tests are cited as `file › 'test name'`. "Planned" = not implemented yet, with the task that will add it. Tests marked
**(docker)** run only with `VIBEM_IT_DOCKER=1`; all others run in `scripts/gate.sh`. Keep this file in sync: a fix of
a security bug adds its control and test here in the same commit.

## Reporting a vulnerability

Please report vulnerabilities privately by email to **vibemachinehq@gmail.com** (not in public issues), with the
version or commit, steps to reproduce and the impact you expect. You get an answer within a few days; fixes are
released as soon as they are ready and credited if you wish.

Supported versions: security fixes go into the newest release (`0.5.x` at the moment, see the GitHub releases) and
`main`; there are no backports to older versions before 1.0. Upgrades: [`OPERATIONS.md`](OPERATIONS.md).

## 1. Assets

| Asset                                                           | Where it lives                                                                                                                          | Impact if lost                                               |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Owner password and sessions                                     | `owner` / `sessions` tables (argon2id hash; SHA-256 of the cookie secret)                                                               | full control of every project, node and secret               |
| API tokens (`owner`, `controller:*`, `run:*`, `node:*`, `join`) | `api_tokens` (SHA-256 only); CLI copy in `~/.config/vibem/config.json` (0600); node token in `node.json` (0600)                          | per scope (owner token = full control)                       |
| Vault secrets and `master.key`                                  | `secrets` table (AES-256-GCM, name as AAD); key from `VIBEM_MASTER_KEY`, `VIBEM_MASTER_KEY_FILE` or `<data>/master.key` (0600)            | provider API keys, git admin token, project secrets          |
| Provider credentials (OAuth logins)                             | node data dir `accounts/<id>/claude\|codex` (0700/0600), SPEC §17.30                                                                     | owner's Claude/Codex subscription; a burnt refresh token     |
| Project code and git credentials                                | node `<root>/<slug>/sessions` (cloned per session, VM-955) + `browse`; git provider admin token (vault); per-project machine-account token (`issueScopedToken`)     | code theft, cross-project leaks, pushes to foreign repos     |
| Transcripts, artifacts, logs, events                            | master `<data>/transcripts/<run>.jsonl`, `events` table, pino logs; node spool (`<data>/spool`)                                          | contain code, prompts, tool output and possibly secrets      |
| The host itself                                                 | the master's machine and every node, often shared with the owner's other services and projects                                        | the owner's other services and data                          |

## 2. Trust boundaries

```
 owner (browser / vibem CLI)
        │  B1: password → cookie session, owner token; Origin/Host checks; plain HTTP on a LAN or HTTPS (proxy)
 master (Fastify + SQLite, vault, transcripts)            ◄── B4 also: run/controller tokens call the API from sessions
        │  B2: join token → node token; WSS /api/v1/nodes/ws; hello.proto
 node daemon (host user, docker socket, git credentials, data dir)
        │  B3: container: limits, no-new-privileges, no host network, explicit mounts
 session (run/controller/chat container: agent + tools + MCP servers)
        │  B4: internet, package registries, MCP servers, LAN
 outside world
```

- **B1 owner ⇄ master.** Login is always required (decision 40): argon2id password, 48 h sliding / 30 d absolute
  cookie session (`HttpOnly`, `SameSite=Lax`, `Secure` behind HTTPS), optional auto-login for single listed addresses
  (`VIBEM_TRUSTED_CIDRS`). For requests without a bearer token: Host allow-list for trusted access and Origin check
  (`master/src/auth/browser.ts` `BrowserGuard`, applied in `registerAuth`'s `onRequest` hook in
  `master/src/auth/routes.ts`). The CLI uses an owner bearer token.
- **B2 master ⇄ node.** Single-use join token (1 h) → node token (`NodeService.join` in
  `master/src/nodes/service.ts`); the node channel accepts only `node:<id>` grants (`/nodes/ws` `preValidation` in
  `master/src/api/nodes.ts`); `hello` first within 10 s, protocol version must be `PROTOCOL_VERSION`
  (`packages/shared/src/constants.ts`) or the one before it, else the node is cordoned. The master trusts a node only for its own runs; the
  node fully trusts the master (it executes `run.start` and receives secrets).
- **B3 node ⇄ session.** Everything a session writes is untrusted for the node. Container hardening in
  `DockerRuntime.createBody` (`node/src/docker/runtime.ts`); mounts from `WorkspaceManager.prepare`
  (`node/src/workspace.ts`: session `ws/` rw, `meta/` ro; no shared mirror since VM-955) and `NodeDataDir.sessionData`
  (`node/src/data-dir.ts`: tools/config/skills/mcp ro, cache rw, one account dir rw). Pushes are done by the node on
  the host after the run (`WorkspaceManager.push`), never by trusting the session's repo config.
- **B4 session ⇄ internet / MCP / dependencies.** The agent reads untrusted text (web pages, issues, dependency
  READMEs, MCP tool output) and runs untrusted code (package install scripts, MCP servers). By default the session has full
  networking on its project's own bridge network (`vibem-proj-<project>`, G19); the run network policy per mode (config `network.<mode>.policy`: `full | allowlist | none`, internal network + egress-proxy sidecar, `planRunNetwork` in `shared/src/config/network.ts`, task 178) applies at run start (`node/src/runs.ts`). Its VibeMachine API access is limited by its run token
  (project-confined, dies at run end) and runaway guards. Untrusted integration results hold the run's merge for the
  owner (VM-856); CI output counts as the project's own only for runs started by push, schedule or workflow_dispatch of
  the repo itself on a protected ref — never a fork pull request's (VM-1538, `git/ci-trust.ts`).

## 3. Threats and controls

### T1. Misbehaving or prompt-injected agent (inside its session)

Scenario: the agent (or text it read) tries to reach other projects, escalate its token, flood the master, or edit
owner-only settings.

| Control                                                                                       | Code                                                                                            | Test                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every route declares scopes; guard runs before validation                                     | `registerRoute` (`master/src/api/register.ts`), `authorize`/`scopeAllows` (`master/src/auth/authorize.ts`) | `master/test/scope-matrix.test.ts` › 'covers every registry route'                                                                                                                                                                                         |
| Run/controller tokens confined to their project (path incl. `/jobs`, `/artifacts`, `/pipelines` ids, `?project=`, body) | `resolveTarget`, `projectRestriction`, `authorize` (`master/src/auth/authorize.ts`)             | `scope-matrix.test.ts` › 'every :id route open to controller/run tokens resolves its project (task 407)', 'a run token cannot list another project through ?project=', 'a run token cannot create items in another project through the body', 'a confined token gets 404 for objects that do not exist, an owner reaches the handler', 'a project controller cannot touch a global inbox item' |
| Event stream confined to the token's project                                                  | `subscriptionFor` (`master/src/events/ws.ts`)                                                   | `master/src/events/events.test.ts` › 'confines run and project-controller tokens to their project'                                                                                                                                                         |
| Event stream: run tokens get other runs' transcripts/logs only for runs `runs.read` lets them read (VM-1284) | `runReadFilter` (`master/src/events/ws.ts`), `readsOtherRuns` (`master/src/runs/read-scope.ts`) | `master/src/events/events.test.ts` › 'streams run transcripts and logs to a run token only for runs it may read (VM-1284, VM-1773)'; `master/src/events/ws-run-scope.test.ts` |
| Run token dies when the run ends; bearer never widened                                        | `TokenService.resolve`/`grantFor`, `TERMINAL_RUN_STATUSES` (`master/src/auth/tokens.ts`); bearer branch of the `onRequest` hook (`routes.ts`) | `master/src/auth/tokens.test.ts` › 'run tokens carry the run project and die when the run ends', 'a token from a trusted network stays scoped, and an invalid token is not upgraded to owner'                                                     |
| Only the owner manages tokens and secrets                                                     | route scopes in `packages/shared/src/api/routes.ts`                                             | `master/test/rights.e2e.test.ts` › 'secrets, API tokens, inbox secret answers'; `master/src/secrets/secrets.test.ts` › 'is owner-only'                                                                                                                  |
| Runaway guards and per-token rate limits (task 171)                                           | `GuardService` (`master/src/guards/service.ts`)                                                 | `master/test/guards.test.ts` › 'a run creating tasks beyond its guard gets 429 for that call and goes on; one notice counts the refusals (VM-1309)', 'token bucket per credential: burst, then 429 with Retry-After, refilled over time'                                   |
| Input hygiene (control chars / ANSI escapes, length limits; tasks 124, 125, 198)              | `LINE_CONTROL_CHARS`, `TEXT_LIMITS` (`packages/shared/src/schemas/common.ts`)                 | `master/test/input-hygiene.test.ts` › 'rejects control characters in names and titles (task 125)'; `master/test/memory.test.ts` › 'POST memory kind=state honours the state cap and the run read-only rule (task 198)'                                     |
| Run cannot push outside `push_allow` (dead pushurl + `pushInsteadOf` in read-only session config + credential helper limited to allowed URLs) | `writeSessionConfig`, `sessionGitConfig`, `credentialHelperScript` (`node/src/workspace.ts`) | `node/src/workspace.test.ts` › 'a run cannot push to a repo outside push_allow; allowed pushes work; the node pushes the run branch', 'answers only for the allowed repo URLs, with the token from the env'; `node/test/workspace-isolation.test.ts` › 'removing its dead pushurl does not let the run push (rewrite in the read-only session config)' |

| Run containers hold only a **read-only** git token; the push token stays on the node, which pushes `vibem/run-<id>` after the container exited; both tokens revoked at the run's end (task 238) | `NodeRunDispatcher.issueGitCredentials`/`endGit` (`master/src/runs/dispatch.ts`), `containerSecrets`/`gitCredentials` (`node/src/runs.ts`), `GiteaProvider.issueScopedToken` `scope`/`revokeScopedTokens` | `dispatch.test.ts` › 'issues a project-scoped git token…', 'read-only repos only: no push token at all (task 238)'; `node/src/runs.test.ts` › push-token case; `master/test/gitea.it.test.ts` › 'run tokens (task 238): the read token of a write collaborator cannot push…' (real Gitea, `scripts/gitea-it.sh`) |
| Gitea regular mode: the run fetches through the master's read-only git proxy with a per-run token limited to its project's provider repos (push refused, other repos 404, revoked at run end); the regular token never enters the container; no Gitea MCP server (tasks VM-236–VM-238) | `GitReadProxy`/`registerGitReadProxy`/`projectReadProxyUpstream` (`master/src/git/read-proxy.ts`), `NodeRunDispatcher.readProxyEnv`/`dropGiteaMcp`, `readProxyRewrites` (`node/src/workspace.ts`) | `read-proxy.test.ts`; `dispatch.test.ts` › 'regular mode with the read proxy…', 'regular mode: the gitea MCP server is left out…'; `master/test/gitea.it.test.ts` › 'a non-admin user end to end (VM-238)…' (real Gitea, `scripts/gitea-it.sh`) |
| SSH deploy key and pinned host keys never leave the master (task VM-963): runs and nodes reach SSH repos only through the git proxy's SSH bridge; the node's own git uses a node-only proxy token (session branch push only, push rules apply, never in a container); merges of SSH repos run on the master; no node message carries the key | `GitReadProxy.issueNode`, `SshMerger` (`master/src/git/read-proxy.ts`, `ssh-merge.ts`), `sshSource` (`master/src/app.ts`), `sshEnv`/`remoteArgs` (`node/src/workspace.ts`) | `master/test/ssh-key-master-only.e2e.test.ts` › 'no node message carries the key…'; `node/src/workspace-clone.test.ts` › 'VM-963: the node pushes SSH repos through the proxy…'; `node/test/ssh.it.test.ts` (scripts/ssh-it.sh) |

Owner confirmation of destructive controller actions (task 147) and the run network policy (task 178) are in place
(see §7 and B4). Note: the push restriction inside the session is a usability guard; the boundary is the token: the session's `VIBEM_GIT_TOKEN`
is read-scoped at the git provider (task 238, Gaps G5 — fixed).

### T2. Malicious dependency or MCP server

Scenario: `npm install` / `uv` / an MCP server runs attacker code inside the session.

| Control                                                                               | Code                                                                              | Test                                                                                                                                       |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Same containment as T1/T3 (container, limits, token scope)                            | see T3                                                                            | see T3                                                                                                                                     |
| Provider CLIs and MCP servers are installed per node into `tools/` (tasks 257, 259, 291); release binaries (e.g. gitea-mcp) are verified by sha256 or a checksums file before install | `node/src/tools.ts` | `node/src/tools.test.ts` › 'installs bin/<command> when the sha256 or the checksums file matches', 'a checksum mismatch, an unlisted asset or a missing member fails the install' |
| VibeMachine's own dependencies: frozen lockfile + permissive licences only            | `scripts/gate.sh`, `scripts/license-check.mjs`, `scripts/license-policy.json`     | `scripts/license-check.test.mjs`                                                                                                           |
| VibeMachine's own production dependencies: `pnpm audit --prod` advisories (warn-only, offline-tolerant; task 242) | `scripts/gate.sh` "audit" step (`VIBEM_GATE_AUDIT=0` skips) | manual: gate summary shows `ok`/`warn audit: N vulnerabilities found`/`warn audit: unavailable` |
| Tools/config/skills/MCP bundles mounted read-only into sessions                       | `NodeDataDir.sessionData` (`node/src/data-dir.ts`)                                | `node/src/data-dir.test.ts` › 'puts data-dir tools first on PATH and mounts the account read-write with the provider variable'             |
| Package caches per project (`cache/<project>/` rw), shared seed only read-only          | `NodeDataDir.sessionData` / `projectCacheDir` (`node/src/data-dir.ts`)            | `node/src/data-dir.test.ts` › 'mounts a per-project cache read-write and the shared seed read-only, never one cache for all (task 237)' |

Network allowlist: `DockerRuntime` egress sidecar (`node/src/egress/script.ts`, tests `egress/script.test.ts`, `VIBEM_IT_DOCKER=1 runtime.it.test.ts` "restricted egress"), used at run start for the policies `allowlist` and `none`; MCP install + health check on nodes (task 137), autonomous tool updates with a
smoke test before switching `current` (task 211). Dependency advisories: the gate's warn-only `pnpm audit --prod`
step (task 242). Not covered: advisories of the tools nodes install into `tools/`, and the
audit never blocks the gate (Gap G9).

### T3. Session attacking the node or the master

Scenario: the session writes files the node later reads or executes on the host (git hooks/config, symlinks), or
abuses its mounts.

| Control                                                                                                                                       | Code                                                                                                | Test                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every session clones its repos fresh from the remotes (no shared mirror, no alternates); the only mounts are the session `ws/` (rw) and its `meta/` (ro) (tasks 206, VM-955) | `WorkspaceManager.prepare`, `cloneSessionRepo` (`node/src/workspace.ts`)                           | `workspace-isolation.test.ts` › 'the run git dir is its own session repo; only the session and its meta dir are mounted (VM-955)'; **(docker)** `node/test/workspace.it.test.ts` › 'the run edits, adds and commits as the node uid; a denied push is readable; meta is read-only'                                                |
| Every node git call runs with `core.hooksPath=/dev/null`, `core.fsmonitor=false`; the import fetch adds `GIT_CONFIG_NOSYSTEM=1`              | `HARDENED`, `WorkspaceManager.run`, `push` (`node/src/workspace.ts`)                                | `workspace-isolation.test.ts` › 'hooks, fsmonitor and pack hooks planted by the run are not executed by the node push on the host', 'a hook in the browse copy or the staging repo (defence in depth) is not executed by node git calls'                                                                                                                   |
| Reads of a session worktree (file browser, prompt context) use a git dir of the node's own, not the session's git config (VM-2255) | `withWorktreeGit` (`node/src/worktree-git.ts`) | `node/src/worktree-git.test.ts` |
| Push goes to the URL from the master record, never to `origin` of a repo the run could edit                                                   | `WorkspaceManager.push` (imports the branch into the session's staging repo `push/<repo>.git`, pushes `repo.remote`)            | `workspace-isolation.test.ts` › 'a remote.origin.url rewritten by the run is not used by the node push'                                                                                                                                                                                                                                  |
| Session `.git` validated before the host reads it: real dirs, no `commondir`, alternates only the old shared mirror of a session prepared before VM-955, **no symlink in the parts git reads** (task 220), and the import fetches from a node-made git dir with only those parts (VM-2409) | `assertPlainGitDir`, `assertNoLinks`, `importView` (`node/src/workspace.ts`)                                      | `workspace-isolation.test.ts` › 'refuses a session repo redirected to other repositories (gitfile, symlink, commondir, alternates)', 'refuses symlinks into another project repo inside objects/ and refs/ (task 220)', 'refuses a symlinked packed-refs, HEAD or refs file in the session .git (task 220)'                       |
| Names and repo paths validated (no `..`, no traversal into other projects)                                                                    | `assertSafeName`, `safeRelPath` (`node/src/workspace.ts`)                                           | `workspace.test.ts` › 'rejects unsafe names and paths'                                                                                                                                                                                                                                                                                   |
| Container: image's non-root user (or the node uid, task 207), `no-new-privileges`, init, memory = memory+swap, CPUs, PIDs, never `host` network, mounts read-only unless explicitly rw, no restart, labels | `DockerRuntime.createBody` (`node/src/docker/runtime.ts`)                                          | `node/src/docker/runtime.test.ts` › 'sets limits, labels, mounts and keeps the run off the host network'; **(docker)** `node/test/runtime.it.test.ts` › 'runs with limits visible in docker inspect, streams output, feeds stdin and files, removes the container', 'a process above the memory limit is OOM-killed and reported as oom (tasks 131, 368)' |
| Session secrets never in Docker `Env` (stored in the container config on disk): first stdin line, evaluated by the run image entrypoint (task 252) | `splitSecretEnv` (`node/src/runs.ts`), `secretsLine`/`createBody` (`node/src/docker/runtime.ts`), `images/vibemachine-run/entrypoint.sh` | `runtime.test.ts` › 'secretEnv sets only VIBEM_SECRETS_STDIN…'; **(docker)** `runtime.it.test.ts` › 'session secrets reach the command through the run image entrypoint, never Config.Env (task 252)' |
| No docker socket in sessions (with `docker_in_run.enabled` only a filtered proxy socket scoped to the run's own labelled objects: `node/src/docker/socket-proxy.ts`, `proxy-policy.ts`, tasks 97, 181); orphaned run containers removed                                                                                 | `createBody` (no socket mount), `DockerRuntime.reapOrphans`                                         | **(docker)** `runtime.it.test.ts` › 'reapOrphans removes managed run containers of inactive runs (node restart)'                                                                                                                                                                                                                         |
| Node data dir: accounts and locks 0700, account files 0600, imports skip symlinks                                                             | `NodeDataDir.init`, `providerDir`, `importAccount`, `tighten` (`node/src/data-dir.ts`)              | `data-dir.test.ts` › 'creates every part; accounts and locks are private', 'copies a login once with private permissions and skips symlinks'                                                                                                                                                                                              |
| Transcripts accepted only for the node's own runs                                                                                             | `TranscriptService.ingest` (`master/src/transcripts/service.ts`)                                    | `master/src/transcripts/transcripts.test.ts` › "drops entries of unknown runs and of another node's run, acknowledging them"                                                                                                                                                                                                              |

Required ordering (documented, enforced by the caller once wired): `push()` only after the run's container has exited,
otherwise the session could swap `.git` entries between `assertPlainGitDir` and the fetch (TOCTOU). Wiring: task 42.

### T4. Compromised node

Scenario: a node machine is taken over, or its node token leaks.

| Control                                                                                               | Code                                                                                 | Test                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node token is not an API token: no registry route allows the `node` scope; `/events` refuses it        | route scopes, `authorize`; `subscriptionFor` (`master/src/events/ws.ts`)             | `scope-matrix.test.ts` › 'covers every registry route'; `events.test.ts` › 'rejects anonymous, node and malformed subscriptions before the upgrade'                                                          |
| Node channel only for `node:<id>` tokens; join tokens single use, 1 h                                  | `/nodes/ws` `preValidation` (`master/src/api/nodes.ts`), `NodeService.join`/`createJoinToken` | `node/test/channel.e2e.test.ts` › 'rejects non-node tokens on the channel and bad join requests', 'joins with a single-use join token, connects, heartbeats and reconnects after a master restart'             |
| Re-joining revokes the old node token and drops the old socket                                        | `NodeService.join`, `attach` (`NODE_WS_CLOSE.replaced`)                               | `channel.e2e.test.ts` › 'marks silent nodes unreachable and back to ready on reconnect; re-joining replaces the node token'                                                                                  |
| Strict message schema; `hello` first; malformed → close `4400`                                         | `NodeService.onMessage` (`NodeToMasterMessage`), `NODE_WS_CLOSE` (`packages/shared/src/schemas/node-protocol.ts`) | `channel.e2e.test.ts` (as above)                                                                                                                                                                             |
| Protocol mismatch → node cordoned, socket closed `4426` (`protocolMismatch`), agent stops reconnecting | `NodeService.onHello`; `NodeAgent` close handler (`node/src/agent.ts`)                | `channel.e2e.test.ts` › 'cordons a node with another protocol version and the agent stops reconnecting'                                                                                                     |
| A node can only write transcripts/usage of runs placed on it                                          | `TranscriptService.ingest`                                                           | `transcripts.test.ts` › "drops entries of unknown runs and of another node's run, acknowledging them"                                                                                                        |
| Node token stored 0600                                                                                 | `saveNodeConfig` path in `node/src/config.ts`                                        | `channel.e2e.test.ts` › 'vibem-node join stores the node token 0600 and run connects until stopped'                                                                                                          |
| Session secrets only for an active run placed on the asking node, only over TLS/loopback (or the owner's opt-in), project-scoped vault values only, audited by name | `SessionSecrets.forRun` (`master/src/secrets/session.ts`), `NodeAgent.requestSecrets` (`secureMasterUrl`) | `session.test.ts`; `session-secrets.e2e.test.ts` › 'delivers the env of an active run…', 'plain ws:// to a LAN address…', 'a re-joined (revoked) node token…' |
| MCP catalog never holds secret values: literal secret-looking env/header values refused, `{{secret:NAME}}` resolved only into the session env of runs that get the server; import moves literals to the vault | `McpService.validate` / `importValue` / `sessionSecrets` (`master/src/mcp/service.ts`), `renderMcpConfig` | `master/test/mcp-user.test.ts`; `session-secrets.e2e.test.ts` › 'adds the vault secrets the run's MCP servers reference…'; `agent-adapters/src/mcp.test.ts` (task 136) |
| Delivered values are redacted from the run's spool before it is written; never stored in the node data dir | `TranscriptSpool.setSecrets` / `append` (`node/src/spool.ts`) | `spool.test.ts` › 'redacts registered values from lines and events before writing…'; `session-secrets.e2e.test.ts` |
| Wipe node-local logins (`POST /nodes/:id/wipe-accounts`, owner only; accounts held by a session are kept) | `NodeService.wipeAccounts`, `NodeDataDir.wipeAccounts` | `session-secrets.e2e.test.ts` › 'wipe-accounts removes node-local logins…' |

Residual risk (by design): a node sees the code, git credentials and session secrets of every run placed on it.
Revoke = delete the node token / re-join (the channel closes, no more secrets); `vibem node wipe-accounts` removes its
local logins (task 214). Secrets need TLS or loopback unless `VIBEM_NODE_SECRETS_INSECURE=1` (G2).

### T5. LAN devices and cross-site attacks (CSWSH, CSRF, DNS rebinding)

| Control                                                                                                                                          | Code                                                                                              | Test                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Origin check for every non-bearer request incl. WS upgrades: same origin (via trusted proxies) or `VIBEM_ALLOWED_ORIGINS`; `Origin: null` refused | `BrowserGuard.isAllowedOrigin` (`master/src/auth/browser.ts`), `onRequest` hook in `registerAuth` | `master/test/browser-security.test.ts` › 'rejects a WebSocket upgrade from a foreign Origin (task 121)', 'rejects state-changing requests from a foreign Origin, allows same-origin and bearer callers', 'rejects logout from a foreign Origin (no body CSRF)', 'accepts VIBEM_ALLOWED_ORIGINS (dev server) on a WebSocket upgrade'; `master/src/auth/browser.test.ts` › 'rejects foreign, null, non-http and port/scheme-mismatched origins' |
| Trusted-address owner only when Host is an IP literal, `localhost` or a `VIBEM_PUBLIC_HOSTS` name                                                 | `BrowserGuard.isKnownHost`, `trustedOwner` in `registerAuth`                                      | `browser-security.test.ts` › 'does not grant owner access to a request for a foreign Host (task 122)', 'grants trusted access for IP hosts, localhost and VIBEM_PUBLIC_HOSTS names'; `browser.test.ts` › 'rejects other names and malformed hosts'                                          |
| Auto-login only for single addresses; subnets refused at startup; nothing trusted by default                                                      | `singleHostProblems` (`master/src/auth/network.ts`), `loadEnv` (`master/src/env.ts`)               | `master/src/env.test.ts` › 'refuses subnets in VIBEM_TRUSTED_CIDRS at startup (decision 40, task 225)'; `master/src/auth/trusted.test.ts` › 'nothing is trusted by default'                                                                                                                  |
| `X-Forwarded-For` only from `VIBEM_TRUSTED_PROXIES`                                                                                              | Fastify `trustProxy` from env; `TrustedNetworks`                                                  | `trusted.test.ts` › 'rejects a spoofed X-Forwarded-For from an untrusted peer', 'a trusted proxy cannot launder a spoofed hop: the first untrusted address counts'                                                                                                                         |
| Cookie session: hash stored, `HttpOnly`, `SameSite=Lax`, 48 h sliding / 30 d max                                                                   | `AuthService.checkSession`/`expiryFrom` (`master/src/auth/service.ts`), `setSessionCookie`         | `master/src/auth/auth.test.ts` › 'stores only the hash of the session secret', 'keeps a session used within 48 h and ends it after 48 h idle (decision 40, task 225)', 'ends a session 30 days after login even with constant activity (task 225)'; `browser-security.test.ts` › 're-issues the session cookie with a fresh Max-Age when the session slides (task 123)' |
| Login brute force: 5 failures per IP / 15 min → 429; argon2id                                                                                    | `LoginRateLimiter` (`master/src/auth/rate-limit.ts`), `argon2idHasher` (`password.ts`)             | `auth.test.ts` › 'blocks an IP after repeated failures, even with the right password, until the window passes', 'parallel guesses cannot exceed the limit', 'hashes with argon2id and verifies'                                                                                            |
| App previews (`/api/v1/preview/<run>/<port>/`, task 158): owner only, active run, port in `preview.ports`; responses get `CSP: sandbox` without `allow-same-origin` (opaque origin, cannot use the owner's session); `Authorization` and `vibem_*` cookies never forwarded; app `Set-Cookie` confined to the preview path, `vibem_*`/`__Host-` names dropped; redirects kept inside the prefix | `registerPreviewRoutes`, `forwardHeaders`, `responseHeaders`, `confineCookie` (`master/src/api/preview.ts`) | `master/test/tunnel.e2e.test.ts` › 'proxies HTTP with the owner credentials stripped…', 'confines cookies and redirects…', 'refuses anonymous callers…' |

TLS proxy profile: `docker-compose.proxy.yml` (Caddy, VM-13; `scripts/proxy-it.sh`). First-run setup needs the one-time setup code (G6, task 239);
clickjacking headers are set (G8, task 241).

### T6. Leaks via transcripts, artifacts, logs and events

| Control                                                                                                                             | Code                                                                                                         | Test                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Redactor`: secret keys, token patterns (`sk-ant-`, `sk-`, `gh?_`, `vbm_`, `Bearer …`) and exact vault values                       | `Redactor`, `SECRET_PATTERNS` (`packages/shared/src/redact.ts`, re-exported by `master/src/redact.ts`); `SecretVault.loadRedactions`/`put` → `addSecret` (`master/src/secrets/vault.ts`) | `master/src/redact.test.ts` › 'redacts secret keys, patterns and registered values without mutating input'; `secrets.test.ts` › 'registers stored values with the redactor (startup, put and rotation)'                    |
| Logs: pino records redacted; request URLs via `redactUrl` (also 404/5xx); 404 message does not echo secrets (tasks 116, 119)         | `createLogger` (`master/src/logger.ts`), `redactUrl`, request serializer in `master/src/app.ts`              | `redact.test.ts` › 'writes redacted JSON lines', 'redacts secret query parameters and keeps the rest'; `master/src/app.test.ts` › 'logs request URLs with query secrets redacted, also for 404 and 5xx'; `master/test/contract.test.ts` › 'does not echo query secrets in the 404 error message (task 116)', 'does not echo path secrets in the 404 message (task 119)' |
| Stored text: registered vault values (≥ 8 chars, exact only) replaced in every API JSON body except `/secrets`, `/auth/*` (task 246) | `preValidation` hook in `master/src/app.ts`, `Redactor.redactValues` | `secrets.test.ts` › 'replaces registered values in stored text: tasks, their history and search index, memory (task 246)'; `redact.test.ts` › 'replaces only registered values of at least 8 characters, no patterns, and keeps untouched input' |
| Transcripts redacted before storage                                                                                                 | `TranscriptService.ingest`/`clean` with `redact` from `app.ts`                                               | `transcripts.test.ts` › 'redacts secrets, sets session_ref and transcript_ref, publishes nothing without a bus'                                                                                                           |
| Events (stored and broadcast) and job output redacted                                                                               | `EventBus.publish` (`master/src/events/bus.ts`); `JobService` `redact`                                       | `secrets.test.ts` › 'never stores or broadcasts a registered secret or a vbm_ token', 'redacts vbm_ tokens even without a configured redactor', 'keeps the value out of logs and the activity log'                       |
| Secret values never returned by the API; validation errors don't echo them                                                          | `master/src/api/secrets.ts`, `SecretVault.reveal` (project-scoped)                                           | `secrets.test.ts` › 'creates, lists, replaces and deletes; the value never comes back', 'validates input without echoing the value', 'scopes secrets to projects for the runtime and keeps the scope on replace'           |
| Vault crypto: AES-256-GCM, name bound as AAD, wrong key never yields garbage; key file 0600                                         | `SecretVault` (`vault.ts`), `loadMasterKey` (`master/src/secrets/key.ts`)                                    | `secrets.test.ts` › 'stores AES-256-GCM ciphertext, never the value, and round-trips it', 'binds the value to its name (a copied row does not decrypt)', 'fails safely with a wrong key: reports unreadable names, never returns garbage', 'prefers VIBEM_MASTER_KEY, then the key file, then the data-dir key (generated once, mode 0600)' |
| Tokens/sessions stored as SHA-256 only; secrets shown once                                                                          | `hashSecret` (`master/src/auth/service.ts`), `TokenService.create`                                           | `tokens.test.ts` › 'stores only the SHA-256 of the secret and returns the secret once'                                                                                                                                    |
| Owner CLI token file 0600                                                                                                           | `packages/cli/src/settings.ts`                                                                               | `packages/cli/test/core.e2e.test.ts` › 'logs in with the password from stdin, stores an owner token 0600, logout revokes it'                                                                                             |
| Master data dir 0700, DB/WAL and transcripts 0600 regardless of umask | `ensurePrivateDir`/`ensurePrivateFile`/`restrictFile` in `master/src/fs-private.ts`, used by `startMaster` (`server.ts`), `openDatabase` (`db/database.ts`; SQLite gives -wal/-shm the DB file mode) and `FileTranscriptStore` (`transcripts/store.ts`); an existing 0755 dir we own is tightened, a foreign-owned one is warned about | `server.test.ts` "data dir permissions (task 231)" (both tests); `transcripts.test.ts` "keeps the directory 0700 and transcript files 0600 regardless of the umask (task 231)" |

Not covered: bare 40-hex tokens (Gitea style) without a token-ish key or scheme next to them (G7). The node redacts
delivered secret values in its spool (T4) and its own log (`node/src/node-log.ts`); recorded fixtures and staged files are scanned by the gate's "secrets" step (`scripts/secret-scan.mjs`, task 242;
Gaps G7, G10).

### T7. Root host runtime

The `host` runtime (SPEC §3.4, task 466) runs a session directly on the node as a transient systemd service
`vibem-run-<id>` (`HostRuntime`, `node/src/host/runtime.ts`): the session's mounts become `BindPaths=` /
`BindReadOnlyPaths=` in the unit's own mount namespace, limits are `MemoryMax` (no swap), `CPUQuota` and `TasksMax`,
secrets go through a 0600 `EnvironmentFile=` deleted once the unit runs, non-root runs get `NoNewPrivileges`,
policy `none` gets `PrivateNetwork=yes` and restricted egress (allowlists) is refused (it needs Docker). Isolation is
weaker than Docker: the run shares the node's kernel namespaces for processes, users and the network. A node offers
it only while its setting `runtime.allowed_runtimes` lists `host` (`master/src/runs/placement.ts`); passwordless sudo
or root for a project with Full machine access needs the owner-only node setting `runtime.allow_full_access`
(VM-36). Tests: `node/src/host/runtime.test.ts` (unit properties, secrets file, full access) and
`packages/node/test/host.it.test.ts` against the host's real systemd (`scripts/host-it.sh`). No threat/control table
and no checklist item yet.

### T8. Provider credential burning (refresh-token rotation)

| Control                                                                                                                      | Code                                                                                    | Test                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Credentials are per-account dirs owned by VibeMachine (`accounts/<id>/`), mounted **read-write** so token refreshes persist  | `NodeDataDir.sessionData` (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`)                          | `data-dir.test.ts` › 'puts data-dir tools first on PATH and mounts the account read-write with the provider variable'; **(docker)** `node/test/data-dir.it.test.ts` › 'tools from the data dir are on PATH, the account dir is writable and a token refresh persists' |
| The host user's own `~/.claude`, `~/.codex`, `~/.claude.json` are never a mount source                                        | `NodeDataDir.assertNotHostLogin`                                                        | `data-dir.test.ts` › "never mounts the host user's own ~/.claude or ~/.codex"                                                                                                                                                        |
| One session per account at a time (single-writer lock, FIFO wait, stale lock of a dead node process taken over)              | `AccountLocks` (`node/src/data-dir.ts`)                                                 | `data-dir.test.ts` › 'a second session waits until the first releases, or times out', 'takes over a lock whose node process is gone (node restart)'; **(docker)** `data-dir.it.test.ts` › 'a second concurrent session for the same account waits for the lock' |
| Tests never use real providers: mock `claude`/`codex` CLIs + scenarios, incl. "refresh token already used"                    | `packages/agent-adapters/testkit/` (`mock-cli.mjs`, `scenario.mjs`)                     | `packages/agent-adapters/test/testkit.test.ts` › 'auth invalid (refresh token used): exactly the recorded event sequence'                                                                                                            |

In place since: the account pool with the lock taken at session start (task 41, `vibem account …`; the node's run
start acquires it in `node/src/runs.ts`), Claude `setup-token` and Codex device logins (`vibem account setup-token`,
`vibem account login`; tasks 213, 229), and secret delivery over the node channel (task 214, T4).

## 4. Known incidents mapped to controls

| Task | What happened                                                                                                                                                                                                                         | Control now                                                                                                                               | Regression test                                                                                                                       |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 121  | `/api/v1/events` accepted any Origin; with trusted networks any LAN web page could read all events (cross-site WebSocket hijacking).                                                                                                    | `BrowserGuard.isAllowedOrigin` in the auth `onRequest` hook for every non-bearer request (WS + HTTP).                                     | `browser-security.test.ts` › 'rejects a WebSocket upgrade from a foreign Origin (task 121)'                                           |
| 122  | Any Host accepted: a DNS-rebinding page became same-origin and, from a trusted network, the owner (could mint an owner token).                                                                                                        | Trusted owner only for IP literal / `localhost` / `VIBEM_PUBLIC_HOSTS`; unknown Host → anonymous (must log in).                            | `browser-security.test.ts` › 'does not grant owner access to a request for a foreign Host (task 122)'                                 |
| 206  | Runs mounted the project dir rw incl. the bare mirror: a run could plant `hooks/pre-push` (executed on the host by the node), rewrite `remote.origin.url` (node pushes its credentials to an attacker) and remove its dead pushurl.    | Per-session repos (cloned fresh, no shared mirror since VM-955), `HARDENED` git options, push to the recorded URL, read-only session config with `pushInsteadOf`. | `workspace-isolation.test.ts` (first five tests, see T3)                                                                              |
| 209  | A fixture recording mounted the host's `~/.codex/auth.json` read-only; Codex refreshed, could not save, the refresh token was burnt — owner had to re-login.                                                                           | Per-account rw dirs in the node data dir, one session per account (`AccountLocks`), `assertNotHostLogin`; tests use mock CLIs.            | `data-dir.test.ts` › "never mounts the host user's own ~/.claude or ~/.codex", 'a second session waits until the first releases, or times out' |
| 220  | Symlinks inside the session `.git` (`objects/xx`, `objects/pack`, `refs/*`) were followed by host git: the node imported another project's commits and pushed them to this project's remote.                                         | `assertPlainGitDir` walks every part of `.git` git reads with lstat (`assertNoLinks`; the rest, e.g. linked hooks, is left out of the git dir the import fetches from, VM-2409); push only after the container exited (task 42).                  | `workspace-isolation.test.ts` › 'refuses symlinks into another project repo inside objects/ and refs/ (task 220)', 'refuses a symlinked packed-refs, HEAD or refs file in the session .git (task 220)' |
| 231  | Master outside Docker (umask 022) created the data dir 0755, `vibemachine.db` (+WAL/SHM) and transcripts 0644 — any local user could read vault ciphertext, token hashes and transcripts. | Fixed: data dir 0700, DB/WAL/SHM and transcripts 0600 regardless of umask (`master/src/fs-private.ts`). | `server.test.ts` "data dir permissions (task 231)"; `transcripts.test.ts` umask test |
| 337  | A project controller set `repo.credential` to any unscoped vault secret (the owner's Claude setup token) and pointed `remote` at its own host; the node sent the secret as HTTP Basic on the next fetch. | Repo `credential` and changing an existing repo's `remote` are owner only (403 for controllers, also in `POST /projects`), like mirrors (task 335). | `projects.test.ts` › 'a project controller cannot bind a vault secret as repo credential or redirect a credentialed remote (task 337)' |
| 338  | A run wrote `include.path /etc/passwd` into its session `.git/config`; the node's post-run push loaded that host file (disclosure of node-readable files, any repo-config key reachable through includes). | `assertPlainGitDir` refuses session `config`/`config.worktree` with an `[include]`/`[includeIf]` section. | `workspace-isolation.test.ts` › 'refuses a session config that includes host files (task 338)' |
| 407  | `POST /environments/:id/deploy` and `GET /deployments/:id` did not resolve the object's project: a `controller:<other>` token deployed another project's environment and read its deployments. | `resolveTarget` maps `/environments/:id` and `/deployments/:id` to their project; a matrix test fails for any new confined `:id` route without a project mapping. | `scope-matrix.test.ts` › 'every :id route open to controller/run tokens resolves its project (task 407)' and the matrix rows for both routes |

Also fixed: secrets in request URLs logged / echoed in 404s (116, 119), run tokens changing owner-only task fields
(126), unbounded token names and control characters (124, 125), run overwriting project state through memory (198).

## 5. Coexistence rules that are security controls (CLAUDE.md)

- Services on the host that VibeMachine did not start (often the owner's own way into the machine) are never
  stopped, restarted or reconfigured; a security test must not leave them unreachable.
- Everything VibeMachine starts is prefixed `vibem-` and carries a memory limit; never touch other containers/volumes.
- Test servers bind ports 3101–3119 only; the dev instance is `vibem-dev` on 3100.
- Never mount the host's own `~/.claude` / `~/.codex`; real provider calls only when a task's acceptance requires it.
- Never write secrets to the repo, logs or fixtures; tests never create repos or tokens on a real git server (only on
  the throwaway `vibem-test-gitea`).

## 6. Security testing checklist

Run in every 5th testing session. Start a throwaway master on a test port (e.g. 3105) from `packages/master/dist`
(`pnpm build` first), with `VIBEM_DATA_DIR` under a fresh `/tmp` dir; stop it and remove the dir at the end. Record
each item as pass / fail / n/a (not implemented yet) in the session report; a fail becomes a `[bug][security]` task
with repro, pinned as `it.fails` where possible.

1. **Data dir permissions (231).** Start a master with a permissive umask, wait for `/api/v1/health`, list modes:

   ```sh
   (umask 022; VIBEM_PORT=3105 VIBEM_HOST=127.0.0.1 VIBEM_DATA_DIR=/tmp/vs/data VIBEM_ROLE=master \
     node packages/master/dist/main.js &)
   find /tmp/vs -printf '%m %p\n'
   ```

   Expect `700` for the data dir and `transcripts/`, `600` for `master.key`, `vibemachine.db*` and transcript files.
   Node side: `stat -c '%a %n'` on the node data dir `accounts/` and `locks/` (700), `node.json` (600), the spool dir
   (700). Automated part: `data-dir.test.ts` › 'creates every part; accounts and locks are private'.

2. **Origin check (121).** Automated: `browser-security.test.ts` (whole file). Manual, master with
   `VIBEM_TRUSTED_CIDRS=127.0.0.1`:

   ```sh
   curl -si --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
     -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H 'Origin: http://evil.example' \
     http://127.0.0.1:3105/api/v1/events             # 403; with Origin http://127.0.0.1:3105 → 101
   curl -si -X POST -H 'Origin: http://evil.example' http://127.0.0.1:3105/api/v1/auth/logout   # 403
   curl -si -X POST -H 'Origin: null' http://127.0.0.1:3105/api/v1/auth/logout                  # 403
   ```

3. **Host check / DNS rebinding (122).** Automated: `browser-security.test.ts` › 'does not grant owner access to a
   request for a foreign Host (task 122)'. Manual (same master):

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: rebind.evil.example:3105' http://127.0.0.1:3105/api/v1/tokens  # 401
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3105/api/v1/tokens  # 200 (trusted)
   ```

4. **Sessions and login.** Automated: `auth.test.ts` (48 h idle, 30 d max, rate limit), `env.test.ts` › 'refuses
   subnets in VIBEM_TRUSTED_CIDRS at startup (decision 40, task 225)'. Manual: six wrong `POST /auth/login` → the
   6th is `429` with `Retry-After`; the `Set-Cookie` of a login has `HttpOnly; SameSite=Lax`.
5. **Token scopes.** Automated: `scope-matrix.test.ts` (whole file), `tokens.test.ts`, `events.test.ts` › 'confines
   run and project-controller tokens to their project'. Manual: create two projects, a run in A and
   `POST /tokens {scope:"run:<runA>"}` (only while the run is active; an ended run → `409`); with that token `GET /projects/<B>/tasks` → `403`, `GET /secrets` → `403`,
   `POST /tokens` → `403`; after the run ends the token gives `401`. A `node:<id>` token on any registry route (e.g.
   `GET /projects`) → `403`, on `/api/v1/events` → `403`. Devices (task 521): a device exposed for project A only →
   a run of B whose task requires its label fails with `409 device_unavailable`; `PATCH /nodes/:id/devices/:dev
   {allowed_projects}` with a controller token → `403`.
6. **Node channel and protocol mismatch.** Automated: `channel.e2e.test.ts` (whole file). Manual: reuse a join token
   after a successful join → `401`; a `ws` client with a node token sending `hello` with `proto: 1` → close code
   `4426`, `GET /nodes/<name>` shows `cordoned` and a `node.status` activity entry exists; an owner token on
   `/api/v1/nodes/ws` → `403`.
7. **Run container hardening.** Automated: `runtime.test.ts` › 'sets limits, labels, mounts and keeps the run off the
   host network'; `VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/runtime.it.test.ts`. Manual, during a mock-CLI
   run:

   ```sh
   docker inspect vibem-run-<id> --format '{{.Config.User}} {{.HostConfig.SecurityOpt}} {{.HostConfig.NetworkMode}}
     {{.HostConfig.Memory}} {{.HostConfig.PidsLimit}} {{json .HostConfig.Mounts}}'
   docker exec vibem-run-<id> sh -c 'id -u; grep NoNewPrivs /proc/1/status'
   ```

   Expect a non-root uid, `[no-new-privileges]`, not `host`, memory and PIDs set, writable mounts only the session
   `ws/`, `/vibem/account` and `/vibem/cache`, no `docker.sock`, `NoNewPrivs: 1`.

8. **Session repo and symlink attacks (206, 220).** Automated: `pnpm vitest run packages/node/test/workspace-isolation.test.ts`
   (9 tests) and `VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/workspace.it.test.ts`. Manual exploration: in
   a prepared session try new tricks against `WorkspaceManager.push` — e.g. `.git/config` with `core.sshCommand`,
   `include.path`, `extensions.*`, a gitfile `ws/.git`, hard links into another project's session repo, a session branch
   name with `..` — and check nothing runs on the host (marker file) and no foreign objects reach the remote.
9. **Redaction.** Automated: `redact.test.ts`, `secrets.test.ts` › 'never stores or broadcasts a registered secret or
   a vbm_ token', `transcripts.test.ts` › 'redacts secrets, sets session_ref and transcript_ref, publishes nothing
   without a bus', `contract.test.ts` (tasks 116, 119). Manual: `vibem secret set PROBE_SECRET` with a random value;
   send it (and a fresh `vbm_…` token, an `sk-ant-…` string) in a URL query, a 404 path, a task title and a mock-CLI
   transcript line (scenario echoing it); then `grep -r` the value over the master data dir and log, `GET /activity`,
   an `/api/v1/events` subscription and `GET /runs/<id>/transcript?format=raw` → no hit.
10. **Credential mount rules (209).** Automated: `data-dir.test.ts` › "never mounts the host user's own ~/.claude or
    ~/.codex" and the AccountLocks tests; `VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/data-dir.it.test.ts`.
    Manual, while sessions run:

    ```sh
    docker ps -q --filter name=vibem- | xargs -r docker inspect --format '{{.Name}} {{range .Mounts}}{{.Source}}:{{.RW}} {{end}}'
    ```

    No source under `~/.claude` or `~/.codex`; every `accounts/<id>` mount is `true` (rw) and appears in at most one
    running container.

11. **Vault and key.** Automated: `secrets.test.ts` › 'master key' and 'SecretVault' suites. Manual: start the
    master with a different `VIBEM_MASTER_KEY` → it starts, logs unreadable secret names, a reveal fails (there is
    no HTTP reveal route: a node's `secrets.request` gets `secrets.result {ok:false, error.code: internal}`);
    `sqlite3 vibemachine.db 'select * from secrets'` shows no plaintext.
12. **Coexistence.** the host's other services (e.g. `systemctl is-active <service>`) are `active` before and after; `docker ps -a` shows no new
    containers without the `vibem-` prefix and `docker ps -q --filter name=vibem-test-` is empty at the end; `ss -ltnp`
    shows no leftover listener on 3101–3119; the session's commits contain no secrets (`git log -p` grep for
    `vbm_`, `sk-`, `eyJ`).
13. **Gaps review.** Re-check the [Gaps](#7-gaps) list: probe one open gap with a concrete repro and update this
    file.

## 7. Gaps

Weaknesses without a control or task yet (found while writing this document; to be filed as tasks by the owner/dev
session). Ordered by priority.

- **G1 Repo remote URL was unvalidated — fixed (task 235).** `repoRemoteProblem` (`shared/src/schemas/repo.ts`)
  refuses local paths, `file://`, remote helpers (`ext::`, `fd::`), other schemes and passwords in URLs for every
  principal; the node allows only http/https transports for remote calls (`WorkspaceManager.remoteArgs`:
  `protocol.allow=never` + `protocol.http(s).allow=always`, checked before git runs) and scopes its credential
  helper to the provider origin (`credential.<origin>.helper`, `GitCredentials.origin`); the session helper answers
  only for allowed remotes of that origin. Tests: `shared/src/schemas/repo-remote.test.ts`, `node/src/workspace.test.ts`
  "remote transports and node credentials (task 235)", `master/test/repos.test.ts` › scopes.
- **G2 Node channel and API over plain HTTP/WS — secrets part fixed (task 214).** Session secrets are refused over
  plain `ws://` to/from non-loopback peers on both sides (node: `secureMasterUrl`, master: `request.protocol`/loopback
  check in the WS route) unless the owner sets `VIBEM_NODE_SECRETS_INSECURE=1` on master and node for a trusted
  LAN/VPN. Since task 260 the node channel has its own TLS with a CA pinned at join (`https://` master URL, same
  port), so node tokens, join tokens and secrets travel encrypted for nodes joined that way. Still open: run sessions'
  API calls (run tokens) and the owner's browser use plain HTTP unless a TLS proxy is in front; the session cookie is
  `Secure` only behind HTTPS. Mitigation: the TLS proxy profile (`docker-compose.proxy.yml`, VM-13); TLS into run
  sessions (task 470).
- **G3 Container hardening — partly fixed (task 236).** `DockerRuntime.createBody` now drops every capability
  (`CapDrop: ['ALL']`; an explicit root run keeps `CHOWN DAC_OVERRIDE FOWNER FSETID SETUID SETGID KILL`), the egress
  sidecar too, and allows only `bridge`, `none` and `vibem-*` networks (no `host`, no `container:<id>`). Tests:
  `runtime.test.ts` 'drops every capability…', runtime IT with `VIBEM_IT_DOCKER=1`. Still open: the root filesystem
  stays writable (agents install toolchains into the per-run container; DECISIONS 2026-11-25), and runs as root need the
  owner's opt-in (task 139; node setting `runtime.allow_full_access`). Session secrets no longer travel in `Env`
  (first stdin line, task 252, T3).
- **G4 Shared read-write cache across projects — fixed (task 237).** Each session gets only its project's cache
  `cache/<project id>/` read-write at `/vibem/cache` (no project → no cache); `cache/shared/`, if the owner fills it,
  is mounted read-only at `/vibem/cache-seed`. Disk accounting per project follows with task 132.
- **G5 Git token readable by the agent (medium).** The run env carries `VIBEM_GIT_TOKEN`; the credential helper and
  dead pushurls do not stop an agent from using the token directly. Push restrictions therefore hold only if the
  project machine account (`issueScopedToken`) has `read` access on read-only/reference/`push_deny` repos and the
  token is per run (or short-lived) rather than per project. Must be verified when runs are wired (task 42); test
  idea: from a run, `git push https://$VIBEM_GIT_USER:$VIBEM_GIT_TOKEN@…/<readonly-repo>` must be refused by the
  provider.
  *Verified 2026-11-25 (security session 20): open and exploitable.* A mock-CLI run pushed `HEAD:main` and a new
  branch `evil` to its own workspace repo with `$VIBEM_GIT_TOKEN`, bypassing the credential helper (no branch
  protection on provisioned repos). Task 238 (high).
  *Second layer (task 287):* the default branch and `merge_to` of every repo the provider hosts are protected —
  pushes only by the admin account the master acts as, no force push, no deletion — at provisioning, on branch changes
  and reconciled on every master start, so even a leaked node push token (`vibem-runs-push`) cannot rewrite them.
  Test: `gitea.it.test.ts` › 'protected branches (task 287)…'.
  *Fixed 2026-11-25 (task 238):* the master issues two tokens of the project's machine account — `vibem-runs`
  (read scopes, `VIBEM_GIT_TOKEN`, the only one the container sees; also the gitea MCP server's token) and
  `vibem-runs-push` (write, `VIBEM_GIT_PUSH_TOKEN`, only when a repo may be changed) which the node strips from the
  container env and uses for its own clone and the post-run push of `vibem/run-<id>`. Both are revoked at the provider
  when the run ends (or is lost); token calls per project are serialised so a revocation never hits the next run's
  token. Verified against a real Gitea: the read token of a write collaborator reads but its push is refused.
  Remaining (task 287): branch protection of `main`/`merge_to` on provisioned repos as a second layer against a leaked
  node push token.
- **G6 First-run setup is unauthenticated — fixed (task 239).** `POST /auth/setup` now needs a one-time setup code
  (80 bits, printed in the master log at startup while no password exists, or `VIBEM_SETUP_CODE`); a LAN device or run
  container that reaches a fresh master first gets 403, and code guesses share the login rate limit. Tests:
  `auth.test.ts` (403 without the code, rate limit), `app.test.ts` (log line).
- **G7 Redaction pattern coverage — patterns fixed (task 240), node side open.** `SECRET_PATTERNS` now also covers
  JWTs, PEM private keys, 40-hex tokens next to a token-ish key or the `token` auth scheme (plain git SHAs stay),
  passwords in URLs and `*_TOKEN=`/`*_SECRET=`/`*_PASSWORD=`/`*_API_KEY=` assignments (`redact.test.ts`, task 240
  test). Delivered secret values are redacted on the node before spooling (task 214, `TranscriptSpool.setSecrets`, T4).
- **G8 No browser security headers — fixed (task 241).** `X-Frame-Options: DENY`, `frame-ancestors 'none'`,
  `nosniff`, `Referrer-Policy: same-origin` from the `onRequest` hook in `master/src/app.ts`; test `app.test.ts`
  "sends browser security headers on every response, errors included (task 241)". Full CSP with the M4 UI.
- **G9 Dependency vulnerability scan — partly fixed (task 242).** The gate runs `pnpm audit --prod` as a warn-only,
  offline-tolerant step ("audit"; advisories or an unreachable registry show as `warn`, never a failure;
  `VIBEM_GATE_AUDIT=0` skips it). Open: dev dependencies, the tools nodes install into
  `tools/` (provider CLIs, MCP servers), and no OSV scan; a finding only warns.
- **G10 Secret scan of fixtures and commits — fixed (task 242).** The gate step "secrets" runs
  `scripts/secret-scan.mjs --staged`: the `Redactor` token shapes (duplicated from `SECRET_PATTERNS`, parity checked
  in `scripts/secret-scan.test.mjs`) over every `fixtures/`, `__fixtures__/` and `recordings/` directory under
  `packages/` and over the files staged in git; a hit fails the gate and prints `file:line pattern masked-value`,
  never the value. Known fakes are allowed with a `secret-scan: allow` comment on the line or an entry in
  `scripts/secret-scan-allowlist.json`. The master's gitleaks scans (merge, mirror push) honour the same marker and
  `gitleaks:allow` (VM-1310). Open: already-committed history is not scanned.
- **G11 `assertNotHostLogin` was path-based only — fixed (task 243).** Mount sources and login dirs are compared
  after `realpath` (symlinks into `~/.codex` are refused), against the node user's home, `/root` and every home in
  `/etc/passwd`. Tests: `data-dir.test.ts` "host login protection (task 243)".
- **G12 Account lock not enforced by the mount API — fixed (task 243).** `NodeDataDir.sessionData` takes an
  `AccountLease` (only `AccountLocks.acquire` creates one) and re-checks that the lock file still names this holder and
  process; a released or taken-over lease is refused. Test: 'mounts an account only with a live lease of this process'.
- **G13 Spool files relied on the directory mode — fixed (task 243).** `TranscriptSpool` chmods its dir 0700 and its
  files 0600 on load and writes new files 0600. Test: `spool.test.ts` 'keeps the spool private regardless of umask…'.
- **G14 Previews share the master's origin (medium, task 158).** The sandbox CSP isolates the previewed app, but
  that also stops its own `fetch`/XHR from carrying cookies (opaque origin), and a browser without CSP sandbox support
  would run the app same-origin with the master. Fix: a separate preview origin per run (sub-domain or port) with
  short-lived preview tokens (task 253). *Mitigated (task 253) when `VIBEM_PREVIEW_HOST` is set:* each run port gets
  its own host `<run>-<port>.<suffix>` (a port would not do: cookies ignore ports); a single-use, one-minute token
  from `GET /api/v1/preview-open/<run>/<port>` (owner) becomes a host-only `vibem_preview` cookie bound to that run
  and port; a preview host serves only the proxy (every other route, the API included, is 404 there) and the
  master's host-only session cookie never reaches it. Without the setting (no wildcard DNS), the sandboxed path mode
  with its limits remains.
- **G15 Project controllers can answer gated approvals (high, task 306).** `POST /inbox/:id/answer` allows `O, C`
  without a gate check, so a `controller:<project>` token approves `package_install` requests (the packages install)
  and any `approve-request` gate (deploy, publish, …) that SPEC §5 reserves for the owner. Found in security session
  25 (2026-11-26); pinned as `it.fails` in `packages.e2e.test.ts` › 'a project controller cannot approve a
  package_install request nor lift the policy (task 306)'. Related: controllers may also set `packages.agent_policy` directly.
  *Fixed (task 306, verified security session 30 via test session 29):* approvals and the security keys are owner-only
  unless a danger switch is on (task 319).
- **G16 Controllers could exfiltrate vault secrets through generic remotes — fixed (task 337).** `repo.credential` (task
  332) accepts any existing vault secret and `repo.remote` stays writable for `controller:<project>` tokens, so a
  controller binds e.g. the owner's Claude setup token and points the remote at its own server; the node sends the
  value as HTTP Basic `git:<secret>` on the next fetch. Found in security session 30 (black-box: listener on a test
  port received the value); pinned as `it.fails` in `master/src/projects/projects.test.ts` › 'a project controller
  cannot bind a vault secret as repo credential or redirect a credentialed remote (task 337)'.
  *Fixed (task 337, decision 58; verified black-box in test session 31):* repo credentials and remotes are owner-only.
- **G17 Session `.git/config` includes were read by the node — fixed (task 338).** The post-run import fetches from the
  untrusted session repo; its upload-pack follows `include.path`, so a run makes host git parse any node-readable file
  (path/line disclosure, the run can break its own push). Hooks, fsmonitor, `core.sshCommand`,
  `remote.*.uploadpack/receivepack` were ignored in the same probe (security session 30).
  *Fixed (task 338):* the import refuses a session repo whose config or `config.worktree` has an `include`/`includeIf`
  section (security session 35: `extensions.worktreeConfig` + `[include] path=/etc/passwd` in `config.worktree` →
  'config.worktree has an include/includeIf section', nothing imported).
- **G18 Browser sessions exposed unauthenticated CDP on the default bridge — fixed (task 361).** The DevTools forwarder
  of a browser session (task 165) listens on `0.0.0.0:9222` of the container on Docker's default bridge without any
  secret, and the container gets the project's session mounts (cache read-write). Any container on the bridge — a run
  of another project included — attaches, reads files (`file:///vibem/cache/…`), writes into the project cache via
  `Browser.setDownloadBehavior` + a download, and reads the persistent profile's cookies. Found in security session 35
  (script `/var/tmp/vs36/probe/cdp.mjs` from a plain container and from a beta run against alpha's browser); cache
  part pinned as `it.fails` in `node/src/browsers.test.ts` › 'does not mount the project cache read-write into a
  browser session (task 361)'.
  *Fixed (task 361):* each session gets a random 256-bit token (`VIBEM_BROWSER_TOKEN`, removed from the environment
  before Chromium starts); the forwarder refuses (403, connection closed) every connection whose first request lacks
  `x-vibem-browser-token: <token>`, and only the node adds it (`BrowserManager.resolveTarget` → tunnel target headers,
  overriding any client-sent value). The container mounts only the tools and nix read-only (no cache, config, account;
  a persistent profile stays the only writable mount). Tests: `node/src/browser-forwarder.test.ts` (real forwarder,
  fake Chromium), `browsers.test.ts`, `tunnel.test.ts` › target headers, and `node/test/browsers.it.test.ts` (a
  container on the project's own network gets 403; since task 364 other projects cannot connect at all).
- **G19 Runs of different projects shared the default bridge — fixed (task 364).** Policy `full` put every run on
  Docker's default bridge with inter-container traffic on, so a run reached other projects' dev servers, previews,
  browsers (G18) and the owner's other containers on that bridge by IP. *Fixed:* one bridge network per project
  (`vibem-proj-<project>`) for its `full` runs, its browser session and its egress sidecars; Docker isolates bridge
  networks from each other; the network is removed when the project no longer uses it. Child containers started by a
  run (docker-in-run, task 97) must join the same network when that lands. Terminal containers (workspace terminals,
  session shells of taken-over runs) were on the default bridge until task 491 (test session 50: one project's
  terminal read another's `http.server`); they now follow the project's dev network policy like its runs — test
  `node/test/terminal-network.it.test.ts` (another project's terminal: unreachable; the project's session shell:
  reachable). Tests: `node/test/runtime.it.test.ts` ›
  'a run of another project cannot open a connection to a project's container; the same project can',
  `node/test/browsers.it.test.ts` (another network: no connection; the project network without the token: 403),
  `node/src/docker/runtime.test.ts` › project networks, reapOrphans.
- **G20 Browser token readable through container inspect — fixed (task 389).** Task 361's forwarder token was passed
  as Docker `Env`, so `GET /nodes/:id/containers/:c` (inspect) returned it to `controller:<project>` and
  `controller:global` tokens (and the owner), although `/browsers` is owner-only; with it any container on the bridge
  (a controller session included) drove the browser and read a persistent profile's logins. Found in test session 36.
  *Fixed:* the node hands the token over as a session secret (`RuntimeSpec.secretEnv`, first stdin line decoded by the
  run image's entrypoint — the same path as task 252), never as `Env`. Tests: `node/src/browsers.test.ts` (token only
  in `secretEnv`) and `node/test/browsers.it.test.ts` (real `docker inspect` of the browser container does not contain
  it).
- **G21 Run grants derived from repo remotes — cross-project repo access (high, task 414).** Dispatch builds a run's
  scoped-token grants from every repo remote of the project on the provider origin, and controllers may add repos.
  A `controller:<B>` token adds a repo whose remote is project A's provider-hosted repo; B's machine account then gets
  write on it (Gitea: added as collaborator), B's next run clones A's code and its `vibem/run-<id>` branch is merged
  into A's `main` by the master. Found in security session 40 (black-box on the built-in provider and on a real Gitea
  added at runtime); pinned as `it.fails` in `master/src/projects/projects.test.ts` › 'a project controller cannot add
  a repo whose remote is another project's provider-hosted repo (task 414)'. **Fixed (task 414):** repos carry
  `provider_access` (set only by provisioning or an owner-set remote); dispatch grants, provider merges and branch
  protection skip repos without it (`dispatch.test.ts`, `merge.test.ts` › task 414), and controllers get 403 when they
  add a remote the project's provider hosts or a provider ref (`projects.test.ts` › task 414).
- **G22 Git provider URLs (medium, task 415).** `POST /git/providers` (owner-only) stores any `z.url()` value: a
  non-http(s) URL gives 500 and the stored row breaks `GET /git/providers`; `http://user:pw@…` is stored and listed to
  controllers (`GET /git/providers` is O C). Repo remotes and webhooks already refuse userinfo.
  *Fixed (task 415):* only http(s) URLs without credentials are stored; a corrupt stored row is listed with an error
  (`master/test/git-providers.test.ts` › task 415).
- **Skills (task 145, accepted).** Project skills are created by the owner or that project's controller (403 for other
  projects; global skills only owner/global controller; built-ins read-only; file paths validated at the master and
  again on the node, written only inside the run container). A project controller may override the built-in
  `vibem-protocol` skill for its own project — equivalent to editing the project's prompts, which controllers may do
  (decision 61). Verified in security session 40.
- **G23 Controller provider-remote pre-check is http(s)-only (low, task 455).** Task 426 normalises every http(s)
  spelling of a provider-hosted repo (verified in security session 45: case, `//`, dot segments, `[::1]`, `127.0.0.2`,
  `2130706433`, `0x7f000001`, `0.0.0.0`, `127.1`, `localhost.`, `sub.localhost`, query, `%2D`, fragment → 403), but
  `ssh://git@<provider host>/<other project repo>` is linked for a controller (201, `provider_access` false). Today SSH
  remotes authenticate only with the project's own deploy key, so the other repo should refuse it.
  *Fixed (dev session 47):* `ssh://`, `git+ssh://` and scp-like (`git@host:owner/name.git`) remotes are matched against
  the provider's SSH and HTTP hosts (any port, loopback spellings) and the repo's `owner/name` path → 403 for
  controllers (`projects.test.ts` › task 455).
- **Destructive controller calls (task 147, accepted).** Verified in security session 45: 409 `confirmation_required`
  raises one owner-only `confirm` item per call (repeats reuse it); controllers get 403 answering it and 400 creating a
  `confirm` item; the approval is bound to the controller, the operation and the exact params (another repo, another
  controller, the project id instead of the slug → 409 `confirmation_invalid`), single use, audited in Activity.
- **Delete project (task 452, accepted).** Owner-only (controllers 403 on plan/delete/restore/purge); a trashed project
  is frozen (409 `project_deleted` for owner and controller writes); slugs are not reused while a project is in the
  trash (a new "Shop" becomes `shop-2`); external remotes and kept repos survive the purge. Leftover node data after a
  purge without a connected node → task 454 (fixed: pending purges are re-sent on the node's next hello).
- **G24 Exposed devices were node-wide (high, task 521).** Security session 55: a device exposed for one project
  reached any project's run whose task named its label in `requirements.devices` — and a project controller or a
  prompt-injected agent writes those requirements. *Fixed (dev session 58):* devices carry a project allowlist
  (`allowed_projects`, or `all_projects`), empty by default, owner-only to change (`PATCH /nodes/:id/devices/:dev`,
  controllers 403); a run of another project fails to start with 409 `device_unavailable` ("not allowed for this
  project"); `device.updated` audits the list (`devices.test.ts` › task 521).
- **G25 Attachment redaction keyed on the claimed MIME type (medium, task 556).** Security session 60: text
  attachments are redacted only when the client claims a text type; a `.ts` sent as `video/mp2t` or a `.pem` as
  `application/x-x509-ca-cert` reaches the workspace and the `attachment` artifact with its secrets. *Fixed (task
  556):* `master/src/runs/attachments.test.ts` › 'redacts UTF-8 text files whatever type the client claims (task 556)'.
  Related (task 557, not a leak): replacing an account token rewrites the account's existing vault secret without its
  project scope.

## 8. Maintenance

- A new security-relevant feature adds its threat/control/test rows here in the same commit (with SPEC/DECISIONS as
  usual); a security bug fix adds a row to §4.
- Tests named here must keep their names; renaming one means updating this file (grep for the old name).
