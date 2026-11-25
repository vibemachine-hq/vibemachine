# Codex `exec --json` fixtures (task 38)

- `auth-failed.jsonl` — **recorded** 2026-11-25 with Codex 0.172.0 in `vibemachine-run:dev`: the account's refresh
  failed, so the stream shows `thread.started`, transient `Reconnecting... n/5` errors, a non-fatal error item and
  `turn.failed`. (That recording burnt the host's refresh token — see task 209; real Codex runs wait for a re-login.)
- `tool-call.jsonl`, `resume.jsonl`, `usage-limit.jsonl`, `limit-in-prose.jsonl` — **synthetic**, in the documented
  `codex exec --json` event shapes (thread/turn/item events, `turn.completed.usage`). Replace them with recordings
  once a Codex account is available again (task 38 smoke run).
