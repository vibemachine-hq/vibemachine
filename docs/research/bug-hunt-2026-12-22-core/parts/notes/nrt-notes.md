# Node containers, workspace, files (nrt)

## Read, no defect found
- data-dir.ts account locks (VM-2034): incarnation vs pid logic sound; shared/exclusive TOCTOU handled; no sibling.
- disk.ts GC, purge.ts, images.ts: sound. (Minor perf-only: disk GC "newest per project" can keep a test_stack image
  and treat the real run image as old_run_image -> next run rebuilds. Not data loss; not filed.)
- egress/script.ts: hostAllowed wildcard (`*.x` subdomains only) and CIDR sound; quiet()/keepAlive/timeouts ok.
- clone-plan.ts / clone-snapshot.ts: parsers/diagnostics; cloneMarkerAt hardened (VM-2003); nothing unsafe.
- tunnel.ts: TUNNEL_MAX_STREAMS cap, per-stream idle timeout, WS message size cap — well bounded.
- terminals.ts: scrollback is byte-transparent (no UTF-8 decode), reap/close/closeAll lifecycle sound.
- workspace.ts: assertPlainGitDir/assertNoLinks guard the session .git on import.

## Not reached
engine.ts internals; host/* (setup/detect/pty); self-update/self-remove; browsers/mcp-sidecar; codex-limits;
clone salvage of uncommitted work / submodules / LFS / default-branch change / disk-full in workspace.ts prepare.

## Fifth run (the lead's own reading)

- Sound: `images/vibemachine-run/entrypoint.sh`, `images/vibemachine/entrypoint.sh`, `vibem-clone.mjs`.
- Refuted: a clone killed between `git clone --no-checkout` and the checkout leaves a repo without files that a later start
  keeps. `state.json` is written only after the clone step (`workspace.ts` prepareInRun, afterClone), so it is redone.
