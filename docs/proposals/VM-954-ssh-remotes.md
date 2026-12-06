# VM-954: SSH and other non-HTTP remotes in runs that clone in the container

Status: proposal (research run 01M95QRD6QJNTHJSD08M71Q3QK, 2026-12-06). Part of VM-805. Evidence:
[`docs/research/vm-954/bridge-experiment.md`](../research/vm-954/bridge-experiment.md).

## 1. Question

VM-805 (owner decision 2026-12-06) makes every run clone its repos **inside its container**, fresh from the remote,
with the run's own read credentials, and with no shared node mirrors, alternates or reused checkouts. VM-951 does the
clone in the run image's entrypoint through the master's git proxy (VM-804). That proxy serves only http(s) remotes.
How does a run clone an SSH remote without the project's deploy key entering the container? The task named three
options:

- (a) the master proxies SSH remotes over smart HTTP, with the SSH key from its vault;
- (b) the node fetches SSH remotes into the session dir before the container starts, as a fresh clone per session;
- (c) SSH remotes keep today's path as a documented exception.

It asks for a recommendation with cost and security notes, and an owner question if one is needed. VM-955 (remove
the mirrors from the run path) depends on the answer.

## 2. Current state

**Which remotes exist.** `repoRemoteProblem` (`packages/shared/src/schemas/repo.ts:50`) accepts http(s) URLs, `ssh://`
(and `git+ssh://`, `ssh+git://`), scp-like `user@host:path`, and provider refs (`gitea:owner/repo`). Provider refs
resolve to http(s) clone URLs. Local paths, `file://`, `git://` and remote helpers (`ext::…`) are refused. **So SSH is
the only non-HTTP remote a project can have.** "Other non-HTTP remotes" is an empty set today and should stay so:
`git://` has no authentication or encryption. Only generic repos use SSH; built-in, Gitea, GitHub and GitLab repos are
http(s).

**Vault credentials of http(s) remotes are already solved.** Since VM-804 the read proxy authenticates generic http(s)
remotes with the repo's vault credential on the master (`projectReadProxyUpstream`,
`packages/master/src/git/read-proxy.ts:369`). The task text says vault credentials reach runs "only through the
node's mirror"; that is out of date for http(s). What is left is SSH.

**SSH today (task 323, SPEC §17.33, DECISIONS 2026-11-26).**

- One ed25519 deploy key per project, kept in the vault as an unscoped secret `VIBEM_DEPLOY_KEY_<project id>`
  (`packages/master/src/git/ssh.ts`). Host keys are pinned by `ssh-keyscan` **from the master** (`KnownHosts.ensure`,
  `ssh.ts:192`). A changed host key becomes a pending key plus an urgent inbox item (`recheck`, `ssh.ts:225`).
- The key and the pinned lines go to the run's node in the session env (`sshSource`,
  `packages/master/src/app.ts:1471`), and for node-side merges through `mergeSsh` (`app.ts:1818`). The node strips
  them before the container starts.
- The node writes the key to `<root>/.ssh/<slug>/<session>/` (0600, outside every mount) and runs git with a locked-down
  `GIT_SSH_COMMAND` (`sshEnv`, `packages/node/src/workspace.ts:340`): `-F /dev/null`, `IdentitiesOnly`, no agent,
  `BatchMode`, `StrictHostKeyChecking=yes`. It uses this for the mirror fetch (`syncMirror`, `workspace.ts:1118`), the
  post-run push, push on demand, salvage and `git.merge`. Without a key the node refuses SSH remotes
  (`workspace.ts:300`, `:323`).
- The session repo borrows the mirror's objects (`objects/info/alternates`, `workspace.ts:700`). The container gets no
  credential for SSH repos, so a run **cannot fetch an SSH repo after it starts**. Branches pushed later are invisible:
  the VM-787 symptom that VM-805 removes, kept for SSH repos.

**The read proxy.** It is a streaming pass-through with no cache (`forward`, `read-proxy.ts:226`): per-run token,
project or all scope, a repo resolved per request, audit per fetch, permission checks (VM-898), and own-branch-only
pushes with pack checks (`servePush`, `read-proxy.ts:293`, VM-806). It drops every repo whose remote is not http(s)
(`read-proxy.ts:400`), and `readProxyName` (`:417`) parses only URLs, not scp-like remotes.

**The master can already speak SSH and serve git.** The master image installs `git` and `openssh-client` "for SSH
remotes … and ssh-keyscan host key pinning" (`images/vibemachine/Dockerfile:111`). The built-in provider serves smart
HTTP by running `git http-backend` (`packages/master/src/git/http.ts:22`).

**Other SSH gaps.** These are http(s)-only today and fall out of the same work: the remote poller (task 334,
`packages/master/src/git/poll.ts:93`), mirror sources (`packages/master/src/git/mirrors.ts:241`, DECISIONS "Polling and
mirrors are http(s)-only for now", `docs/DECISIONS.md:896`) and danger-mode repos (SPEC §17 "SSH remotes are left out",
`docs/SPEC.md:2024`).

**Where this run's project stands.** VM-805's handoff measured only http(s) repos: the workspace on the master and
`internal` on Gitea. Run tokens cannot list other projects' repos, so I could not check whether any project uses an SSH
remote today. The design must not break such a project, but there is no pressure to ship SSH before VM-952.

## 3. Options

### (a1) Master SSH bridge: the proxy speaks smart HTTP to the run and SSH to the remote, without a cache

`projectReadProxyUpstream` also resolves SSH repos. For each smart-HTTP request the master opens one SSH channel with
the project's deploy key and the pinned host keys, and runs `git-upload-pack '<path>'` (or `git-receive-pack`). On a
GET it returns the advertisement. On a POST it drops the advertisement, writes the request body, closes stdin and
streams the answer. The run sees the same proxy URL, token and credential helper as for https repos. VM-951's
entrypoint keeps **one** clone path.

- **Does it work?** Smart HTTP is stateless and SSH runs the stateful service (`gitprotocol-http(5)`,
  `gitprotocol-v2(5)`), so this was the main risk. I tested it with git 2.39.5 at both ends (research note). Clone,
  fetch with multi-round negotiation (300 diverged local commits), push, v0, v2, and a v2 client against a server that
  ignores `GIT_PROTOCOL` (stock sshd without `AcceptEnv GIT_PROTOCOL`) all worked, and the clones passed fsck. Two
  things to handle:
  - Intermediate v0 negotiation rounds end with the stateful server exiting 128 ("remote end hung up") after the
    client has its answer. This is not an error.
  - Large upload-pack bodies arrive gzipped and must be inflated.
  Pushes are v0/v1 only (`gitprotocol-v2(5)` has no push command), and a receive-pack exchange is one request in both
  transports, so they bridge directly. The real SSH layer was not part of the test: that would need a container,
  which this run may not start. It is already proven for the same key handling by `packages/node/test/ssh.it.test.ts`,
  and phase 1 tests it end to end with `scripts/ssh-it.sh`.
- **Cost.**
  - Master: no disk. Bytes are piped and the remote server builds the pack. One `ssh` process per request in flight.
  - Latency: one SSH handshake per request. A clone is 2 (v0) or 3 (v2) requests, a no-op fetch 1–2, a fetch with
    heavy negotiation about 7, a push 2 (measured in the note). The handshake cost depends on the network and was not
    measured. OpenSSH connection sharing (`ControlMaster`/`ControlPersist`) on the master can make it one handshake per
    host and minute if needed.
  - Network: like the https proxy today, remote → master → container. VM-805's numbers for the 29 MiB workspace: a full
    clone through the https proxy takes 2.2 s, and the bridge stand-in took 2.2–2.3 s locally.
- **Security.**
  - The deploy key stays on the master once phase 4 is done. Today it is written to every node that runs a session of
    the project, for the session's lifetime, and sent again for each `git.merge`.
  - SSH repos get the same per-run token, scope, revocation, audit and `permissions.<role>` checks as https repos. They
    also get the VM-806 server-side push rules (own run branch only, no force/delete/tags, size and secret checks).
    Today any holder of the deploy key (usually added with write access) can push anything.
  - Host key failures are seen where the pinning lives. The master calls `recheck` itself instead of a node reporting
    back.
  - New surface: run traffic makes the master open SSH connections, but only to the SSH hosts of repos in the token's
    scope.
  - Inputs:
    - the repo path comes from the master DB, already validated (no leading `-`) and shell-quoted like git's own
      `sq_quote`;
    - `GIT_PROTOCOL` comes from the `Git-Protocol` header, allow-listed;
    - the body is opaque pkt-lines, as with https.
  - `ssh` runs from an argv array, never a shell, with the node's options. It adds `ProxyCommand=none`,
    `ClearAllForwardings=yes` and `PermitLocalCommand=no`. A concurrency cap per master and per run bounds load.
- **Effort.** About one dev session for the fetch side (phase 1), half a session for pushes, and one to two sessions to
  move the remaining node-side SSH work (merges, salvage) to the master.
- **Fit.** It extends DECISIONS 2026-12-01 (VM-146/VM-236: a master read proxy instead of deploy keys in runs) and the
  integrations principle (owner 2026-12-06): provider credentials never in containers, and the platform core talks to
  providers. It keeps VM-805's decision word for word: fresh from the remote, no cache.

### (a2) Master fetch-through cache: the master fetches the SSH remote into its own bare repo and serves it with `git http-backend`

On every ref advertisement the master runs `git fetch --prune` over SSH into `<data>/…/<repo id>.git`. It then serves
upload-pack from that repo with the existing http-backend code.

- **Pro:** robust against any server behaviour, because a real git client talks to the remote.
- **Contra:**
  - A long-lived repo copy on the master, with disk use, a per-repo lock, GC, cleanup on remote change and pack
    generation CPU on the master (the reference host is an 8 GB board).
  - Commits that are on no branch (VM-255 starts by SHA) need extra fetches plus `uploadpack.allowAnySHA1InWant`.
  - Pushes would still need the a1 bridge: a push applied to the cache first would report success before the remote
    has it.
  - It is a repo cache, which the owner's VM-805 wording ("no repo cache") argues against, even though runs never mount
    it.
- The a1 experiment removed the reason to prefer this (doubt that v0 negotiation can be bridged). Keep it as the
  fallback if phase 1 meets a server the bridge cannot serve.

### (b) Node clones SSH repos into the session dir before the container starts (fresh per session)

The node keeps receiving the deploy key and runs `git clone` over SSH into the session dir, without alternates.

- **Pro:** reuses `sshEnv`, so the code is cheap (about half a session). The master's load does not change.
- **Contra:**
  - Two clone paths: the container clones https repos (VM-951) and the node clones SSH repos.
  - The run still **cannot fetch an SSH repo after it starts**, which fails the owner decision of 2026-12-06: every run
    type gets fetch/pull, also of branches created after the session started. Adding that later needs a node-owned
    bare repo per session (a small mirror again), because node git must never run in the untrusted session repo once
    the run has started (task 220).
  - Post-run push, push on demand, salvage and merges stay node-side with the key. SSH repos get none of the VM-806
    push rules.
  - The deploy key keeps going to every node.
- **Security:** same as today, minus the shared mirror.

### (c) SSH remotes keep today's mirror + alternates path as a documented exception

- **Pro:** no work now.
- **Contra:**
  - It keeps the shared mirror, alternates and the stale-branch symptom for SSH projects, against the owner decision
    "no shared node mirrors, alternates or reused checkouts". Owner decisions are not reversed by a run (CLAUDE.md
    rule 8), so this needs the owner.
  - VM-955 cannot remove the mirror session code.
  - Two session models stay alive and get tested by nobody, since no current project uses SSH.
- **Use:** only as the **interim** between VM-952 and phase 2 below.

### (d) Not offered: drop SSH remotes

Hosted providers all offer https, but plain SSH servers (gitolite, a bare sshd) do not. The owner's integrations plan
(2026-12-06) keeps "any other git added manually per project with SSH key or login/password from secrets", so SSH
stays. At most the Repos UI can suggest https where the host offers it.

### Summary

| | a1 bridge | a2 cache | b node clone | c exception |
| --- | --- | --- | --- | --- |
| One clone path in the container (VM-951) | yes | yes | no | no |
| Fetch of later branches inside the run | yes | yes | no | no |
| No repo cache / mirror | yes | no (master cache) | yes | no |
| Deploy key leaves the master | no (after phase 4) | no (after phase 4) | yes, every node | yes, every node |
| VM-806 push rules for SSH repos | yes | yes (via a1 push) | no | no |
| Master cost | 1 ssh process per request, no disk | disk, CPU for packs, locks | none | none |
| Effort | ~1 + 0.5 + 1–2 sessions | ~1.5 + push bridge | ~0.5 | 0 |
| Fit with decisions | full | partial ("no repo cache") | fails the 2026-12-06 fetch decision | needs owner reversal |

## 4. Recommendation

**Option a1: the master's git proxy bridges smart HTTP to SSH, with no cache.** It is the only option that meets all
of the owner's 2026-12-06 decisions for SSH repos:

- fresh from the remote with no cache;
- one in-container clone path;
- fetch of later branches;
- the agent pushes only its own branch, checked server-side.

It also keeps the deploy key on the master. The protocol risk is retired by the experiment, and the master already
ships `ssh` and pins host keys. a2 stays the documented fallback for a server the bridge cannot serve. c is used only
as the short interim until phase 2 lands.

**No owner question is needed.** a1 follows existing owner decisions and changes none. The remaining defaults are in §6,
and the owner can overturn them in review.

## 5. Phased plan

Each step ships on its own. The first two unblock VM-955 for SSH repos.

1. **Fetch over the bridge (master, lane R; tests: unit + `scripts/ssh-it.sh` in runs with Docker).**
   - `projectReadProxyUpstream` also resolves SSH repos (`sshRemote` from `git/ssh.ts`), as `{ kind: 'ssh', host, port,
     user, path }` with the project's deploy key. `readProxyName` learns `ssh://` and scp-like remotes.
   - New `git/ssh-bridge.ts`:
     - spawn `ssh` from argv with the node's options plus `ProxyCommand=none`, `ClearAllForwardings=yes`,
       `PermitLocalCommand=no` and `SendEnv=GIT_PROTOCOL`;
     - the key in OpenSSH format, so move `openSshPrivateKey` from `packages/node/src/ssh-key.ts` to `@vibem/shared/node`
       (the master is Debian 12 too, VM-129), in a 0700 per-process directory that is removed on rotate and shutdown;
     - pinned lines from `KnownHosts.lines`;
     - the per-request channel, the advertisement drop, gzip inflate, and v0 exit-128 treated as success once bytes
       were sent.
   - Failures map to 502 with a hint:
     - "Host key verification failed" → `KnownHosts.recheck`, then a hint to accept the key;
     - "Permission denied (publickey)" → add the deploy key (`GET /projects/:id/deploy-key`);
     - timeout or unreachable.
   - Caps on concurrent bridges per master and per run. Audit and permission checks as for https.
   - Afterwards `vibem repo clone/fetch` works for SSH repos in runs, even before VM-951.
2. **SSH repos in the clone plan (node; with VM-951/VM-952).**
   - The clone plan and the in-container git config cover SSH repos: the proxy URL plus `insteadOf` for the remote's
     exact spelling (scp-like too), so `git fetch origin` keeps going to the proxy.
   - VM-952 must keep today's path for SSH repos only until this step is merged: that is the interim (c). After it,
     SSH repos need no mirror for run checkouts.
3. **Pushes over the bridge (master; with VM-806/VM-953).**
   - `servePush`, after `checkPush`, sends the buffered body through an SSH `git-receive-pack` channel and streams the
     upstream's real report-status back.
   - The agent's own-branch push and VM-953's post-run push both work for SSH repos.
   - Test: `ssh-it` push of the run branch; `main`, force and delete refused.
4. **No deploy key on nodes (master + node; after VM-953).**
   - Move the remaining node-side SSH work to the master: `git.merge` of SSH remotes (merge in a temporary bare clone on
     the master, removed afterwards, like the built-in provider's server merges) and salvage.
   - Then stop sending `VIBEM_GIT_SSH_KEY`/`VIBEM_GIT_KNOWN_HOSTS` (`app.ts:1471`, `mergeSsh` `app.ts:1818`) and delete
     `sshEnv` from the node.
   - The same move later fits vault-credential http(s) remotes (`VIBEM_GIT_REMOTE_CREDS`).
5. **Side wins (optional, lane P/N):**
   - SSH in the remote poller (task 334) with `git ls-remote` through the same SSH options;
   - SSH mirror sources (task 335);
   - danger-mode repos with SSH remotes.
6. **Docs (in the same commits as the steps):**
   - SPEC §17.33 (SSH remotes through the master bridge), §6.1;
   - the SECURITY.md row for the read proxy;
   - a DECISIONS entry: SSH remotes reach runs only through the master's bridge, no master repo cache, and the deploy
     key is master-only after phase 4.

## 6. Open questions

None blocks the plan. These defaults are recorded with `vibem assume` and the owner can overturn them in review:

1. **SSH hosts the master cannot reach, only a node can.** Default: unsupported, with a clear error at clone time. The
   master must already reach every SSH host to pin its host keys (`ssh-keyscan` runs on the master), so such a setup
   does not work today either.
2. **Connection sharing** (`ControlMaster`) on the master. Default: off at first. Turn it on only if handshakes prove
   slow or a host rate-limits SSH connections, since a shared connection lives longer than one request.
3. **Interim for SSH projects** between VM-952 and phase 2. Default: they keep today's mirror path (option c) for those
   few weeks. Phase 2 is ordered right after VM-952 in lane R.

## 7. Sources

Inside (this repo, commit a0d24282):

- `packages/master/src/git/read-proxy.ts:226` (`forward`), `:293` (`servePush`), `:369` (`projectReadProxyUpstream`),
  `:400` (http(s) filter), `:417` (`readProxyName`)
- `packages/master/src/git/ssh.ts` (deploy keys, `KnownHosts.ensure` `:192`, `recheck` `:225`, `sshKeyScan` `:130`)
- `packages/master/src/app.ts:1471` (`sshSource`), `:1818` (`mergeSsh`)
- `packages/node/src/workspace.ts:300`, `:340` (`sshEnv`), `:700` (alternates), `:1118` (`syncMirror`),
  `:1302` (`remoteProtocol`), `:1387` (`readProxyRewrites`)
- `packages/node/src/ssh-key.ts` (`openSshPrivateKey`, VM-129)
- `packages/shared/src/schemas/repo.ts:50` (`repoRemoteProblem`)
- `packages/master/src/git/http.ts:22` (built-in smart HTTP via `git http-backend`)
- `packages/master/src/git/poll.ts:93`, `packages/master/src/git/mirrors.ts:241` (http(s)-only)
- `images/vibemachine/Dockerfile:111` (master image: git + openssh-client)
- `docs/SPEC.md` §17.33 (`:3897`), `:2024` (danger repos without SSH); `docs/DECISIONS.md:886` (tasks 323/332),
  `:896`, `:1617` (VM-146/VM-236 read proxy instead of deploy keys)
- `packages/node/test/ssh.it.test.ts`, `scripts/ssh-it.sh` (SSH end to end)
- Tasks VM-805 (owner request, handoff with clone measurements), VM-951–VM-955, VM-804, VM-806; memory "Runs clone
  their repos fresh inside the container, no repo cache" and "Integrations rework: scope, order and principles" (owner
  2026-12-06)
- Experiment: `docs/research/vm-954/bridge-experiment.md`

Outside (read 2026-12-06):

- Git, `gitprotocol-v2(5)`: "Protocol version 2 is stateless by default … all commands must only last a single
  round"; over ssh the `GIT_PROTOCOL` variable "must be set explicitly … The server may need to be configured to allow
  this environment variable to pass"; commands `ls-refs`, `fetch`, `object-info`, `bundle-uri`, no push command.
  <https://git-scm.com/docs/gitprotocol-v2>
- Git, `gitprotocol-http(5)`: smart HTTP "is stateless from the perspective of the HTTP server side. All state MUST be
  retained and managed by the client process"; receive-pack is one POST of commands plus the pack.
  <https://git-scm.com/docs/gitprotocol-http>
- GitLab docs, "Configuring Git Protocol v2": OpenSSH needs `AcceptEnv GIT_PROTOCOL` in `sshd_config`; the Helm chart,
  the Docker image and gitlab-sshd accept it already; clients need git ≥ 2.18.
  <https://docs.gitlab.com/administration/git_protocol/>
- GitLab blog, 2018-12-10, "Git protocol v2 enabled for SSH on GitLab.com".
  <https://about.gitlab.com/blog/git-protocol-v2-enabled-for-ssh-on-gitlab-dot-com/>
- GitHub changelog, 2018-11-07, "Git protocol v2 support".
  <https://github.blog/changelog/2018-11-07-git-protocol-v2-support/>
