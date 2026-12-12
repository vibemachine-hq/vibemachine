# VM-1624: one Codex (ChatGPT) login for every node: lease vs central refresh

Research only: no product code, no tasks filed. Source read: **openai/codex tag `rust-v0.177.0`** (commit
`bc9a4ef2a0554de1e1f8f31733098cf4879efcab`), the codex-cli version our nodes run (run stamps of the codex runs of
2026-12-11: `stamps.cli_version 0.177.0`, `cli_source tools`; `vibem run show 01M9K5DR9526RZRF07MG5B1F23`). In this
document, `codex-rs/` paths are files in that tag and `docs/`/`packages/` paths are files in this repo.

## 1. Question

The owner asked on 2026-12-12 (task VM-1624): *"Can Codex (ChatGPT login) be logged in once, stored centrally, and used
in Docker on any node?"* Today a Codex subscription account is a **node login**: one device login per node, kept in
`<node-data>/accounts/<id>/codex/` (`docs/SPEC.md:4999-5003`). An account dir is never copied to another node
because OAuth CLIs rotate refresh tokens (`docs/SPEC.md:4872-4873`, `docs/SPEC.md:4978`). codex-SD is logged in only
on steamdeck, so the Codex fallback runs only there: 1 Codex run in a week, while 23 dev runs ended `limited`.

The owner wants two options tested, not implemented:

1. **Lease.** The master keeps the one login. One node at a time takes it for its sessions and returns the updated
   `auth.json` afterwards.
2. **Central refresh.** The master holds the refresh token and refreshes it in one place. Sessions get only a
   short-lived access token, so every node can use the account at the same time.

## 2. Current state (VibeMachine)

- Layout: `<node-data>/accounts/<account-id>/codex/` is the session's `CODEX_HOME`. It is bind-mounted read-write at
  `SESSION_PATHS.account` with `CODEX_HOME=<mount>/codex` (`packages/node/src/data-dir.ts:363-372`, `:482-494`). The
  native install puts node data in `/var/lib/vibemachine/node` (`docs/INSTALL-NATIVE.md:66`).
- Sessions on one node share the account dir. The CLI serialises its own refresh (`docs/SPEC.md:4873-4877`,
  decision 66 at `docs/DECISIONS.md:182`). A device login takes the account exclusively through `locks/`
  (`packages/node/src/data-dir.ts:557-600`).
- Login: `vibem account login <a> --node <n>` runs `codex login --device-auth` in a throwaway run-image container
  that writes into the account dir (`docs/SPEC.md:5016-5021`).
- Auth failures: the adapter maps Codex error text to `reason: auth` (`packages/agent-adapters/src/codex.ts:140`,
  `packages/agent-adapters/src/limits.ts:131-134`, which matches "could not be refreshed", "refresh token … already
  used" and "401 Unauthorized"). That marks the node login `invalid` and opens an urgent inbox item
  (`docs/SPEC.md:2513`, `:5011-5014`).
- The master stores nothing for Codex logins. The vault holds Claude setup-tokens and API keys, which reach sessions
  as env over the node channel (`docs/SPEC.md:4980-4984`, `:5025-5030`).
- The Claude path that works everywhere does so because `claude setup-token` gives a long-lived token with no
  rotation (`docs/DECISIONS.md:560-563`). Codex has no equivalent for personal plans (see 3.5).

## 3. Source findings (codex-cli 0.177.0)

### 3.1 When does the CLI refresh?

Codex checks before **every model request**. Each request resolves auth through `AuthManager::auth()`
(`codex-rs/model-provider/src/request_setup.rs:65`), and `auth()` refreshes when `proactive_refresh_reason` says so
(`codex-rs/login/src/auth/manager.rs:2753-2766`). It does not refresh on a timer or at start-up as such: the first
request is simply the first check.

`proactive_refresh_reason` (`manager.rs:3766-3784`) works like this:

- It applies only to managed ChatGPT auth (`auth_mode` `chatgpt`).
- If the access token is a JWT with an `exp`, Codex refreshes when `exp <= now + 5 min`
  (`CHATGPT_ACCESS_TOKEN_REFRESH_WINDOW_MINUTES = 5`, `manager.rs:246`). In this branch it returns before
  `last_refresh` is read.
- Only when the access token has no readable `exp` does it fall back to `last_refresh` older than 8 days
  (`TOKEN_REFRESH_INTERVAL = 8`, `manager.rs:245`). OpenAI's CI/CD guide describes only this 8-day rule
  ([ci-cd-auth]). In 0.177 the access-token `exp` drives refresh, and the 8-day rule is the fallback.

On a **401**, `UnauthorizedRecovery` (`manager.rs:2078-2090`, `:2205-2260`; called from
`codex-rs/core/src/client.rs:3504`, `:3559`) does at most two steps, retrying the request after each:

1. **Reload** `auth.json` from disk, if the account id is unchanged (`manager.rs:3031-3068`). A changed file is used
   as it is.
2. **Refresh** with the refresh token (`RefreshReason::UnauthorizedRecovery`).

If the server still answers 401, the error reaches the user.

Before every refresh there is a **guarded reload**. If `auth.json` on disk changed since Codex cached it (for example
because another process already refreshed), Codex uses the file and does not refresh (`manager.rs:3585-3634`).

**Rotation.** The refresh response may carry a new `refresh_token`, and Codex stores it when present
(`manager.rs:1837-1839`, `RefreshResponse` at `:1929-1933`). The client knows the server's errors
`refresh_token_expired`, `refresh_token_reused` and `refresh_token_invalidated`. They are permanent errors with the
messages "…already used", "…expired" and "…revoked" (`manager.rs:248-253`, `:1902-1925`). `refresh_token_reused`
shows that the server enforces single use. OpenAI's CI/CD guide lists "another machine or concurrent job rotated
the token first" as a reason to reseed ([ci-cd-auth]).

**Unknown from source:** whether the old refresh token dies at once or after a grace period. That is server-side.
Protocol 1 step L6 settles it.

**Failure caching.** A permanent failure is cached for that auth snapshot. Later attempts fail without a network call
(`manager.rs:2027-2029`, `:3110-3124`). A changed snapshot, such as a new file, clears it (`manager.rs:3260`).

### 3.2 Access-token lifetime, access-token-only `auth.json`, expiry mid-session

- **Lifetime:** not in the source. Codex only reads `exp` (`codex-rs/login/src/token_data.rs:157-162`). **Unknown.**
  Step L0 of the protocol measures `exp - iat` with a helper that prints numbers only.
- **Can Codex run on an access token alone? Yes, in two ways:**
  - **(a) `"auth_mode": "chatgptAuthTokens"`** ("ChatGPT auth tokens supplied by an external host application",
    `codex-rs/protocol/src/auth.rs:14-17`).
    - A file with that mode is loaded from `auth.json` like any other mode (`manager.rs:1743-1775`, `:505`). Its
      shape is the one `from_external_access_token` builds: `tokens.refresh_token: ""`, `tokens.account_id`, an
      `id_token`, `last_refresh` (`manager.rs:1954-1985`).
    - It is **never refreshed**: there is no proactive refresh for it (`manager.rs:3767-3770`), the refresh step is
      a no-op (`manager.rs:3684-3690`), and Codex never writes it back (`persist_tokens` refuses any mode but
      `chatgpt`, `manager.rs:1811-1815`).
    - `codex doctor` checks exactly these fields for a stored file in this mode (`codex-rs/cli/src/doctor.rs:1465-1475`).
    - `last_refresh` must be set, or Codex reports "Token data is not available" (`manager.rs:670-681`).
  - **(b) `"auth_mode": "chatgpt"` with an empty refresh token.** Codex works until 5 minutes before `exp`. Then each
    request tries a refresh, fails, logs "Failed to refresh token" and **keeps using the old token**
    (`manager.rs:2760-2765`). After the first permanent failure the network attempts stop (failure caching). It
    works, but it is noisier than (a).
- **Expiry mid-session:** the next request gets a 401, and Codex does reload, then refresh, then gives up:
  - mode (a): the reload picks up a **newer `auth.json` if someone wrote one** and the session continues. Otherwise
    the refresh step does nothing, the retry gets 401 again, and the turn fails with an auth error. Our adapter
    would then mark the node login `invalid` (`packages/agent-adapters/src/limits.ts:131-134`).
  - mode (b): the same, except step 2 is a refresh attempt that fails.
  - Codex does **not** re-read `auth.json` without a 401 or a due refresh. A file written mid-session is picked up
    only at the next 401. See the `AuthManager` doc comment at `manager.rs:2267-2275`.

### 3.3 Env vars and config that pass a token or turn refresh off

| Knob | What it does (0.177) | Use here |
| --- | --- | --- |
| `CODEX_API_KEY` | Platform API key. Read only by `codex exec` (`codex-rs/exec/src/lib.rs:878`, `manager.rs:1660-1666`). | Not a subscription. |
| `CODEX_ACCESS_TOKEN` (or `codex login --with-access-token`, `codex-rs/cli/src/main.rs:526-530`) | Accepts an `at-…` **Codex access token** (personal access token) or an Agent Identity JWT (`codex-rs/login/src/auth/access_token.rs:1-14`, `manager.rs:1700-1735`). The token is checked against `auth.openai.com/api/accounts/v1/user-auth-credential/whoami` (`personal_access_token.rs:10-12`, `:55-66`) and never refreshed (`manager.rs:2160-2166`). | Not a ChatGPT OAuth access token: one put here is treated as an Agent Identity JWT and fails. `at-` tokens exist only for ChatGPT **Business and Enterprise** workspaces ([access-tokens]). See 3.5. |
| `CODEX_REFRESH_TOKEN_URL_OVERRIDE` | Replaces the refresh endpoint (`manager.rs:256`, `:1945-1951`). It takes precedence over the recorded issuer. | Could point sessions at a master endpoint (variant 2c in 5.2). Undocumented and meant for tests, so it may disappear. |
| `cli_auth_credentials_store` (config) | `file` (default) / `keyring` / `auto` / `ephemeral` (`codex-rs/config/src/types.rs:154-163`). | Must stay `file`. `ephemeral` loads nothing from disk (`manager.rs:1738-1741`). |
| Disable refresh | **No env var or config key.** Only the mode in `auth.json` decides: `chatgptAuthTokens` never refreshes. | Option 2 uses that mode. |

`codex exec` rejects the app-server's host-refresh callback (`account/chatgptAuthTokens/refresh`): "chatgpt auth
token refresh is not supported in exec mode" (`codex-rs/exec/src/lib.rs:2643-2650`). So a session running
`codex exec` gets new tokens only by having its `auth.json` replaced on disk.

### 3.4 What the lock files cover

- **`auth.json.lock`** (`codex-rs/login/src/auth/storage_commit.rs:1-68`) is a sidecar of the resolved `auth.json`
  path (mode 0600). Codex takes it with `try_lock` for at most 5 seconds around every `save`, `compare_and_save` and
  `delete` of the file store. "The stable sidecar is never renamed or removed; network requests never hold it."
- **`auth.lock`** (`codex-rs/login/src/auth/storage.rs:195-213`) is an exclusive file lock in `CODEX_HOME`, held by
  `lock_for_write` around read-modify-write sequences (`persist_tokens` `manager.rs:1807`, `save_auth`, `logout`).
- **In one process**, a semaphore `refresh_lock` allows one refresh at a time (`manager.rs:2289`, `:2461`).
- **Across processes on one directory**, nothing locks the HTTP refresh call. Two things keep them safe:
  - the guarded reload before a refresh (3.1), and
  - compare-and-save: `persist_tokens` writes only if the stored refresh token and access token are still the ones
    the refresh began with. Otherwise it fails with "Account credentials changed during refresh"
    (`manager.rs:1816-1823`, `storage.rs:222-230`).

  This is why sessions on one node can share one account dir (decision 66).
- **Across machines, nothing.** A second copy on another node is never seen. This is the gap a lease has to close.

### 3.5 What a refresh changes in `auth.json`

`persist_tokens` (`manager.rs:1799-1842`) rewrites the **whole file atomically**: temp file, fsync, rename, mode
0600 (`storage.rs:274-295`). Afterwards:

| Field | After a refresh |
| --- | --- |
| `tokens.access_token` | new |
| `tokens.refresh_token` | new when the server rotates it (expected, see 3.1) |
| `tokens.id_token` | new when returned (parsed claims plus the raw JWT) |
| `tokens.oauth_provenance` | kept or dropped (`:1829-1830`) |
| `last_refresh` | set to now |
| `auth_mode`, `OPENAI_API_KEY`, `tokens.account_id`, `tokens.login_owner_id` | unchanged |

**A lease must carry back the whole file**, not single fields. The rename gives the file a new inode, so only a
mount of the directory survives a refresh, not a mount of `auth.json` alone. We mount the directory today.

`auth.json` holds no device or host binding. OpenAI documents copying it to headless machines and CI runners
([auth], [ci-cd-auth]).

**Traps found on the way:**

- `codex logout` revokes the stored refresh token on the server (`codex-rs/login/src/auth/revoke.rs:55-77`). Never
  run it on any copy of a shared login.
- Every `codex login` (device code included) first does `logout_with_revoke` on the `CODEX_HOME` it writes to
  (`codex-rs/cli/src/login.rs:130-146`, `:463`). A re-login on steamdeck therefore **revokes the refresh token that
  any lease copy holds too**. That is useful for recovery and fatal for an unreturned lease.
- Business/Enterprise only: a **Codex access token** (`at-…`, created at chatgpt.com/admin/access-tokens, finite
  expiry of 1–90 days, "No expiration" in some dialogs) can be used through `CODEX_ACCESS_TOKEN` with no rotation
  and in parallel, like the Claude setup-token ([access-tokens]). If codex-SD is a Business/Enterprise seat, this
  replaces both options (option 3 below).

## 4. Predictions from the source

| Option | Prediction | Why |
| --- | --- | --- |
| **1. Lease** (copy → use on master → copy back → use on steamdeck) | **Works**, with limits | The file is portable. A refresh during the lease rotates the refresh token and is persisted into the leased copy, so the returned copy is the only live one. OpenAI's own CI/CD guide describes the same pattern: "one `auth.json` per runner or serialized workflow stream", restore, run, write back even on failure ([ci-cd-auth]). **Limits:** sequential only. A node lost after a refresh loses the login: re-login. The pre-lease copy left behind still works until its access token nears `exp`, then fails with "refresh token was already used" (expected `refresh_token_reused`). Whether reusing a token also revokes the newer one (reuse detection) is unknown, so the reuse test is the last, optional step. |
| **2. Central refresh** (access-token-only `auth.json` on master, steamdeck keeps the refresh token) | **Works with limits** (prediction, not documented use) | `chatgptAuthTokens` mode loads from file, never refreshes and never writes (3.2). Parallel use is fine: the copy has no refresh token to rotate. At `exp` a session gets one 401, reloads `auth.json` and continues **only if a newer token was written there**. Otherwise the run fails with an auth error. **Limits:** (i) it relies on a mode documented for app-server host integrations, not for files ([ci-cd-auth] explicitly excludes it), so it may break on a CLI update. (ii) It depends on the access-token lifetime (unknown). (iii) If a refresh on the refresher **revokes earlier access tokens**, which is unknown, every session elsewhere gets a 401 at every refresh. It still recovers if the new file is already in place. (iv) The refresher is a single point of failure. |
| **3. Codex access token** (`at-`, only if codex-SD is Business/Enterprise) | **Works** (documented) | `CODEX_ACCESS_TOKEN` per session, no refresh, parallel ([access-tokens], `manager.rs:1700-1735`). |
| **0. Log codex-SD in on master too** (one more device login, no code) | **Works** (verified pattern) | Independent logins of one ChatGPT account coexist, each with its own refresh token (`docs/DECISIONS.md:567`). A device login revokes only the token in its own `CODEX_HOME`, which is empty on master (`codex-rs/cli/src/login.rs:463`). Cost: one more login to keep alive, and a re-login per node when it goes `invalid`. |

## 5. Live test protocols (owner and global controller, by hand)

### Rules for both protocols

- **Secrets never pass through the controller, a run, a task, the inbox, a log or a chat.** The owner copies files
  between machines over SSH from their own terminal. The helper below prints **only** booleans, times and 8-hex
  SHA-256 prefixes (fingerprints, not reversible), never a token.
- Every step lists what to note. The controller may record the notes (fingerprints, times, exit codes, the
  **first line** of an error) in a task note. Paste nothing else.
- Work in scratch `CODEX_HOME` directories. Touch the live account dir only where the step says so.
- Never run `codex logout` or `codex login` on a copy (3.5 traps).
- Allow 30–45 min for protocol 1. Protocol 2 takes one access-token lifetime of passive watching, plus about 20 min
  of active steps around the expiry.

### Setup (both machines: steamdeck = SD, master node = PI)

Run on each machine as the owner, in a root shell or with `sudo`:

```sh
ND=/var/lib/vibemachine/node                      # node data dir (native default; adjust if moved)
sudo ls "$ND"/accounts/*/codex/auth.json            # on SD: find codex-SD's dir; the owner may confirm the id with
                                                    #   vibem account show codex-SD
ACC=<account dir name from above>                   # e.g. the account id
LIVE="$ND/accounts/$ACC/codex"                      # SD only: the live login
OWN=$(sudo stat -c %u:%g "$ND/accounts")            # uid:gid the node writes account files as
CODEX="$ND/tools/codex/current/bin/codex"           # node-installed codex (0.177.0); PI: check it exists, else
                                                    #   vibem tool update codex --node master
RUNIMG=$(docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -m1 vibemachine-run)
sudo install -d -m 700 -o "${OWN%:*}" -g "${OWN#*:}" /var/tmp/vm1624
```

Save the helper as `/var/tmp/vm1624/authfp.py`. It prints no secrets:

```python
import base64, hashlib, json, sys, time
p = json.load(open(sys.argv[1])); t = p.get("tokens") or {}
fp = lambda s: hashlib.sha256(s.encode()).hexdigest()[:8] if s else "-"
def claims(j):
    try:
        s = j.split(".")[1]; s += "=" * (-len(s) % 4)
        c = json.loads(base64.urlsafe_b64decode(s)); return c.get("iat"), c.get("exp")
    except Exception:
        return None, None
iat, exp = claims(t.get("access_token", ""))
print(json.dumps({
    "auth_mode": p.get("auth_mode") or "(unset = chatgpt)", "last_refresh": p.get("last_refresh"),
    "has_refresh": bool(t.get("refresh_token")), "access_fp": fp(t.get("access_token")),
    "refresh_fp": fp(t.get("refresh_token")),
    "access_lifetime_h": round((exp - iat) / 3600, 2) if iat and exp else None,
    "access_expires_in_h": round((exp - time.time()) / 3600, 2) if exp else None}))
```

Two shell functions:

- `fp <dir>` prints the fingerprint line of `<dir>/auth.json`.
- `probe <dir>` runs the one-word probe with `<dir>` as `CODEX_HOME`, in the run image as the node's user, memory
  capped, like a session. It prints the CLI's last lines and `exit=<n>`.

```sh
fp()    { sudo python3 -I /var/tmp/vm1624/authfp.py "$1/auth.json"; }
probe() { docker run --rm --name vibem-vm1624-probe -m 512m --user "$OWN" -e HOME=/acct -e CODEX_HOME=/acct \
            -v "$1":/acct -v "$ND/tools":"$ND/tools":ro -w /tmp "$RUNIMG" \
            "$CODEX" exec --skip-git-repo-check -s read-only -c model_reasoning_effort='"low"' 'Reply with exactly: OK' \
            2>&1 | tail -n 3; echo "exit=${PIPESTATUS[0]}"; }
```

If Docker is not available on a machine, run the same `codex exec …` on the host:
`sudo -u '#<uid>' env HOME=<dir> CODEX_HOME=<dir> "$CODEX" exec …`, provided `node` is on PATH.

**Success / failure:**

- A probe **succeeds** when it prints `OK` and `exit=0`.
- It **fails on auth** when the output contains `401`, "could not be refreshed", "already used", "expired" or
  "revoked". Note the first line.
- Any other failure, such as `limited` or a network error, means "inconclusive, retry later". A usage-limited
  account cannot tell us anything, so run the protocol when codex-SD has headroom.

**Copying between machines**, run on the owner's workstation (the file goes from one sudo to the other, never to
the screen):

```sh
ssh SD 'sudo cat <src>/auth.json' | ssh PI 'sudo install -m 600 -o <uid> -g <gid> /dev/stdin <dst>/auth.json'
```

Use the same pattern in the other direction. A copy keeps only `auth.json`, not `sessions/` or `*.sqlite`.

### Recovery (both protocols)

1. On SD: `vibem account login codex-SD --node steamdeck`. The owner confirms the device code in the browser. The
   CLI first revokes whatever refresh token is in the live dir (3.5), then writes a fresh login.
2. If the account still shows `invalid` for steamdeck: `vibem account set codex-SD --state ok --node steamdeck`
   (`docs/SPEC.md:5014-5016`).
3. `vibem account set codex-SD --enable`, if protocol 1 disabled it.
4. Remove every scratch copy on both machines: `sudo rm -rf /var/tmp/vm1624`.
5. Check: `vibem account refresh codex-SD` (one tiny call), or the next Codex run on steamdeck, shows the account
   `ok`.

### Protocol 1: lease (copy → use on PI → copy back → use on SD again)

| # | Where | Do | Observe and note | Pass / fail |
| --- | --- | --- | --- | --- |
| L0 | SD | `vibem account set codex-SD --disable`; wait until `vibem run ls --status running` shows no Codex run of codex-SD. Then `fp "$LIVE"`. | **F0** = `refresh_fp`, `access_fp`, `access_lifetime_h` (**answers "how long does an access token live"**), `access_expires_in_h`. | Needs `has_refresh: true` and `auth_mode` unset or `chatgpt`. Otherwise stop: re-login first. |
| L1 | SD | Take the login out of service: `sudo mv "$LIVE/auth.json" "$LIVE/auth.json.pre-lease"`. | No live login is left on SD. This is the "exclusive" half of the lease. | — |
| L2 | owner | Copy `$LIVE/auth.json.pre-lease` (SD) to `/var/tmp/vm1624/lease/auth.json` (PI). First create the dir as in Setup. | `fp /var/tmp/vm1624/lease` on PI equals F0. | Fingerprints equal. |
| L3 | PI | `probe /var/tmp/vm1624/lease` | `OK`/exit. `fp` again: **F1**. | Pass: `OK`, and F1 = F0 (no refresh was due, unless `access_expires_in_h` was < 0.09). **Shows a copy works on another machine.** |
| L4 | PI | **Force a refresh** in the copy by replacing its access token with a fake that "expired" in 1970. Codex then refreshes before the first request (`manager.rs:3773-3779`): `F=/var/tmp/vm1624/lease/auth.json; sudo jq '.tokens.access_token="eyJhbGciOiJub25lIn0.eyJleHAiOjF9.x"' "$F" \| sudo install -m 600 -o "${OWN%:*}" -g "${OWN#*:}" /dev/stdin "$F.new" && sudo mv "$F.new" "$F"` (secret-scan: allow (fake): that fake token is `{"alg":"none"}.{"exp":1}`). Then `probe /var/tmp/vm1624/lease` and `fp`: **F2**. | `OK`. F2 `last_refresh` is now. Note whether `access_fp` and `refresh_fp` changed. | Pass: `OK` and a new `access_fp`. **A new `refresh_fp` means the refresh token rotates (answers 3.1).** An unchanged `refresh_fp` means no rotation, so a lease would not even be necessary. If the probe errors before refreshing (the fake token is refused some other way), wait until `access_expires_in_h` < 0.08 and run `probe` instead. |
| L5 | owner, SD | Return the lease: copy PI `/var/tmp/vm1624/lease/auth.json` to SD `$LIVE/auth.json` (owner `$OWN`, 0600). Then on PI `sudo rm -rf /var/tmp/vm1624/lease`. On SD: `fp "$LIVE"` (= F2), then `probe "$LIVE"`. | `OK`, and `fp` still F2 (no refresh needed). | **Pass = option 1 works end to end.** |
| L6 (optional; can cost a re-login) | SD | **Reuse and grace test**, only if L4 showed rotation. Scratch: `sudo install -d -m 700 -o "${OWN%:*}" /var/tmp/vm1624/stale && sudo cp -p "$LIVE/auth.json.pre-lease" /var/tmp/vm1624/stale/auth.json`. Make it refresh as in L4 (fake access token). `probe /var/tmp/vm1624/stale`. Then immediately `probe "$LIVE"`. | First line of the stale probe's error. Then the live probe's result. Minutes since L4. | Stale fails with "…already used" = single use, no grace (for at least those minutes). Stale **succeeds** = reuse tolerated (grace or no enforcement). **Live then fails with "revoked"/401 = reuse detection revoked the whole login**: run Recovery. Live `OK` = reuse is harmless to the current token. |
| L7 | SD | `sudo rm -f "$LIVE/auth.json.pre-lease"; sudo rm -rf /var/tmp/vm1624/stale`; `vibem account set codex-SD --enable`. | The next Codex run on SD succeeds. | — |

### Protocol 2: central refresh (access-token-only `auth.json` on PI, used in parallel with SD)

In this test **SD plays the central refresher**: it keeps the refresh token and refreshes as usual. PI gets only
derived, refresh-token-free files. codex-SD stays **enabled** on SD the whole time.

Derive a tokens-only file on SD into `/var/tmp/vm1624/at-src/auth.json`. Mode (a) from 3.2; jq writes no token to
the screen:

```sh
sudo install -d -m 700 -o "${OWN%:*}" -g "${OWN#*:}" /var/tmp/vm1624/at-src
sudo jq '{auth_mode:"chatgptAuthTokens", OPENAI_API_KEY:null, last_refresh:.last_refresh,
          tokens:{id_token:.tokens.id_token, access_token:.tokens.access_token, refresh_token:"",
                  account_id:.tokens.account_id}}' "$LIVE/auth.json" \
  | sudo install -m 600 -o "${OWN%:*}" -g "${OWN#*:}" /dev/stdin /var/tmp/vm1624/at-src/auth.json
```

| # | Where | Do | Observe and note | Pass / fail |
| --- | --- | --- | --- | --- |
| C0 | SD | `fp "$LIVE"`, then derive as above and `fp /var/tmp/vm1624/at-src`. | **G0**: `access_lifetime_h`, `access_expires_in_h` (the expiry time T). The derived file shows `has_refresh: false`, `refresh_fp: "-"` and the same `access_fp` as live. | Derived file correct. |
| C1 | owner, PI | Copy SD `/var/tmp/vm1624/at-src/auth.json` to PI `/var/tmp/vm1624/at/auth.json`. On PI: `sudo -u '#<uid>' env CODEX_HOME=/var/tmp/vm1624/at "$CODEX" login status` (read-only, no refresh: `codex-rs/cli/src/login.rs:572-600`). | Login status text. | Pass: it reports a ChatGPT login (any wording without "Not logged in"). Fail: "Not logged in", or a parse error. That would mean the mode cannot be loaded from a file, so option 2 is dead in this form; try variant (b) from 3.2 (`auth_mode` `chatgpt` with `refresh_token:""`) in the same steps. |
| C2 | PI and SD together | Start `probe /var/tmp/vm1624/at` on PI and `probe "$LIVE"` on SD at the same time. Repeat 3 times. | Both `OK`. `fp /var/tmp/vm1624/at` unchanged, and its file mtime unchanged (`stat -c %y`). | **Pass = parallel use works, and Codex never writes the tokens-only file.** |
| C3 | PI | Passive watch until T + 15 min. Every 30 min: `probe /var/tmp/vm1624/at; fp /var/tmp/vm1624/at`, logging only the time, `exit=` and the first error line. In parallel, let SD work normally and log `fp "$LIVE"` each time. | When SD's `access_fp` changes (SD refreshed, normally in the 5 min before T), does PI's next probe still pass **before T**? | PI passes until T, fails after T = predicted. **PI fails before T, right after SD refreshed = refreshes revoke earlier access tokens**: option 2 still works, but every refresh costs every session one 401 and the new file must already be in place. |
| C4 | PI | After T (PI probes now fail with 401): on SD derive a fresh tokens-only file from the now-refreshed `$LIVE` (C0). If SD has not refreshed yet, `probe "$LIVE"` first. Copy it to PI `/var/tmp/vm1624/at/auth.json` and `probe /var/tmp/vm1624/at`. | `OK` again. | Pass = a pushed file revives the copy. |
| C5 (mid-session reload; the key test for option 2) | PI and SD | Do this around the **next** expiry T2: about 6 min before T2 on PI, start a long session: same `docker run` as `probe` but with the prompt `'Run the shell command sleep 600, then reply with exactly: OK'`. About 4 min before T2 on SD: `probe "$LIVE"` (SD refreshes), derive the file, copy it to PI `/var/tmp/vm1624/at/auth.json` while the PI session is still sleeping. | The PI session's final output after T2. | **Pass: `OK`.** The request after `sleep` got a 401, reloaded the newer file (`manager.rs:2216-2233`) and continued. This proves "the master pushes a new access token and running sessions continue". Fail with a 401 error = no reload. Option 2 would then need sessions shorter than one token lifetime: fails for our runs. |
| C6 | both | `sudo rm -rf /var/tmp/vm1624`. Nothing to undo on SD: its live login was never copied with its refresh token. | — | — |

If C3 shows a token lifetime of many days, C3–C5 take days of calendar time but only minutes of work. The owner can
plan C5 for when T2 falls in a convenient hour, because `fp` gives T exactly.

## 6. Implementation sketches (not filed)

### 6.1 Option 1: lease. Size **M**

- **Master storage:** a new account kind "shared Codex login". The vault keeps the canonical `auth.json` as an
  encrypted secret with metadata (generation, `refresh_fp`, `last_refresh`, access `exp`, holder node, lease time).
  Seeding: a device login on any node (the existing flow), after which the node uploads the file once.
- **Lease protocol** (node channel, TLS-only like `secrets.request`):
  - `account.lease {account}` → `{auth_json, generation}`, or `busy {holder}`.
  - The node writes the file into `accounts/<id>/codex/`. Its sessions share it as today (decision 66).
  - The node **pushes every change at once**: it watches `auth.json` for a rename (new inode) and sends
    `account.lease_update {generation+1, auth_json}`. The master applies it with compare-and-set on the generation.
    This makes losing a node mid-lease cost a re-login only if the push itself was lost.
  - When the node's last session of the account ends: a final push, `account.lease_release`, and the node deletes
    `auth.json` but keeps `sessions/` and state.
  - Lease time-to-live comes from heartbeat. A node lost while holding the lease blocks the account until it comes
    back. The owner may "break the lease": the master's last generation becomes current, and if the lost node had
    refreshed since its last push, the next refresh fails with `refresh_token_reused`, leading to `invalid` and a
    re-login.
- **Placement:** a Codex shared account is usable on the holder node, or on any node while the lease is free.
  Otherwise the run waits or falls back, like `limited`. Sequential use is enough for a fallback account (1 run per
  week today). Two lanes on two nodes would alternate.
- **Failure modes:**
  - The node crashes between a refresh and its push. The window is seconds with immediate push.
  - A lease is broken while the old holder is alive. Its next refresh fails, so it is marked `invalid`, never
    silently forked.
  - A `codex login` on a holder revokes the token (3.5). The device-login flow must take the lease.
  - The master restores an old backup: an older generation, then `refresh_token_reused`, then a re-login. The
    backup docs should say so.
- **Docs:** amend SPEC §17.30/§17.30.1 ("never copied to several nodes" becomes "one live copy at a time, under a
  lease") and add a DECISIONS entry. This matches OpenAI's documented CI pattern ([ci-cd-auth]).

### 6.2 Option 2: central refresh. Size **L**

- **Master storage:** the canonical managed `auth.json` with the refresh token in the vault, plus a "home"
  `CODEX_HOME` on one node (the master's in-process node) where refreshes happen.
- **Refresh service:** OpenAI says to let Codex refresh rather than calling the token endpoint yourself
  ([ci-cd-auth]). So the master drives the refresh through the CLI in the home dir, with no model call:
  `codex app-server` → `account/read {refreshToken: true}` ("requests a proactive token refresh before returning",
  `codex-rs/app-server-protocol/src/protocol/v2/account.rs:625-636`). It does this at ~50 % of the access-token
  lifetime and again whenever a session reports a 401. Then it derives the tokens-only document (mode
  `chatgptAuthTokens`, `refresh_token: ""`) and pushes it.
- **Delivery:** a new node message `account.tokens {account, auth_json}`. Each node writes it atomically (rename)
  into `accounts/<id>/codex/auth.json`, which its sessions share. Sessions pick it up at their next 401 (C5). A node
  that connects gets the current document before any session starts.
- **Variant 2c (optional):** run sessions in mode `chatgpt` with a per-session dummy refresh token and
  `CODEX_REFRESH_TOKEN_URL_OVERRIDE=https://<master>/api/v1/codex/oauth/token`. Codex then refreshes 5 min before
  `exp` against the master, which answers with the current access/id token and the same dummy. Benefits: no 401 per
  expiry, and Codex keeps writing a normal file. Costs: an undocumented test override, and the run's TLS trust of
  the master CA. Only if C5 fails or the 401 per expiry turns out costly.
- **Adapter:** a 401 in a session of a centrally refreshed account must not mark the account `invalid` at once.
  First ask the refresher. Only a refresher failure (`refresh_token_*`) is `invalid`, and then for **every** node.
- **Failure modes:**
  - The master or refresher is down longer than the access-token lifetime: every running session fails at `exp`.
  - A disconnected node's sessions fail at `exp`.
  - One refresh failure takes the account down everywhere.
  - A CLI update changes or removes the file mode. Mitigation: extend the conformance check after tool updates
    (`docs/SPEC.md:5100-5103`) with a tokens-only probe.
  - If refreshes revoke earlier access tokens (C3), every refresh costs each session one 401.
  - The refresh token concentrates on the master, a higher-value secret (vault, backups).
- **Docs:** SPEC §17.30.1 gets a third distribution type, plus a DECISIONS entry.

### 6.3 Option 3: Codex access token (`at-`). Size **S**, only for a Business/Enterprise seat

Same path as a Claude setup-token: a vault secret delivered as `CODEX_ACCESS_TOKEN` per session (`docs/SPEC.md:4980`).
The adapter recognises "token expired/revoked". There is a reminder before the token's expiry. No lease, no refresh,
parallel use.

### 6.4 Option 0: one more node login. Size **0** (no code)

`vibem account login codex-SD --node master` gives a second independent login. It does not fit "logged in once", but
it gives the fallback two nodes today.

## 7. Recommendation

1. **Now, no code:** log codex-SD in on the master node too (option 0). The fallback then works on both nodes
   immediately. Before that, the owner checks whether codex-SD is a Business/Enterprise seat. If it is, option 3 is
   the clean answer (S).
2. **Run protocol 1 first.** It is low risk: L0–L5 never leave two live copies, and the only risky step, L6, is
   optional and last. If L3–L5 pass, **build the lease (option 1, M)**. It is the pattern OpenAI documents for CI. It
   needs no undocumented CLI mode, and sequential use is enough for a fallback account.
3. **Run protocol 2 only if the owner wants parallel use** of one login across nodes. Build option 2 (L) only if C1,
   C2 and C5 all pass, and only with the conformance probe in place. It rests on behaviour OpenAI does not document
   for files.

## 8. Open questions (owner)

1. What plan is codex-SD on (Plus/Pro vs Business/Enterprise)? Business/Enterprise makes option 3 available
   ([access-tokens]).
2. Is a second node login (option 0) acceptable as the interim fix, or is "logged in once" a hard requirement?
3. After protocol 1: lease (sequential) is enough, or is parallel use worth option 2's risk and size?
4. Should L6 (the reuse test, which may cost one re-login) be run? It tells us whether a broken lease merely fails
   or also kills the current login. That decides how strict "break the lease" must be.

## 9. Sources

- openai/codex `rust-v0.177.0` (`bc9a4ef2a0554de1e1f8f31733098cf4879efcab`), https://github.com/openai/codex/tree/rust-v0.177.0 —
  files cited inline: `codex-rs/login/src/auth/{manager,storage,storage_commit,access_token,personal_access_token,revoke}.rs`,
  `codex-rs/login/src/token_data.rs`, `codex-rs/protocol/src/auth.rs`, `codex-rs/core/src/client.rs`,
  `codex-rs/model-provider/src/request_setup.rs`, `codex-rs/exec/src/lib.rs`, `codex-rs/cli/src/{main,login,doctor}.rs`,
  `codex-rs/config/src/types.rs`, `codex-rs/app-server-protocol/src/protocol/v2/account.rs`. Read 2026-12-12.
- [auth] OpenAI, "Authentication" (Codex), https://learn.chatgpt.com/docs/auth (redirected from
  https://developers.openai.com/codex/auth), read 2026-12-12.
- [ci-cd-auth] OpenAI, "Maintain Codex account auth in CI/CD (advanced)", https://learn.chatgpt.com/docs/auth/ci-cd-auth.md,
  read 2026-12-12.
- [access-tokens] OpenAI, "Access tokens" (Codex enterprise), https://learn.chatgpt.com/docs/enterprise/access-tokens.md
  (redirected from https://developers.openai.com/codex/enterprise/access-tokens.md), read 2026-12-12.
- Inside: `docs/SPEC.md` §17.30 (4854-4877), §17.30.1 (4977-5030), 2513; `docs/DECISIONS.md` 66 (182), 545-575;
  `docs/INSTALL-NATIVE.md:60-70`; `packages/node/src/data-dir.ts:363-372,482-494,557-600`;
  `packages/agent-adapters/src/codex.ts:140`; `packages/agent-adapters/src/limits.ts:131-134`; run
  `01M9K5DR9526RZRF07MG5B1F23` stamps (codex-cli 0.177.0).
