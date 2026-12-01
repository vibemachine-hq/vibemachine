# Codex `exec --json` fixtures (task 38)

- `auth-failed.jsonl` — **recorded** 2026-11-25 with Codex 0.172.0 in `vibemachine-run:dev`: the account's refresh
  failed, so the stream shows `thread.started`, transient `Reconnecting... n/5` errors, a non-fatal error item and
  `turn.failed`. (That recording burnt the host's refresh token — see task 209; real Codex runs wait for a re-login.)
- `tool-call.jsonl`, `resume.jsonl`, `usage-limit.jsonl`, `limit-in-prose.jsonl` — **synthetic**, in the documented
  `codex exec --json` event shapes (thread/turn/item events, `turn.completed.usage`). Replace them with recordings
  once a Codex account is available again (task 38 smoke run).
- `recorded-tool-call.jsonl`, `recorded-resume.jsonl` — **recorded** 2026-11-25 (task 38 smoke) with codex-cli 0.172.0,
  model `gpt-6-luna`, effort `low`, in `vibemachine-run:dev` (`--cap-drop ALL`, node uid, `CODEX_HOME` = the node
  account dir `codex-pi` from the owner's device login, task 229): the agent runs `cat note.txt` and answers `mango`;
  `exec resume <thread>` answers `MANGO`. Real usage carries `cache_write_input_tokens`. The CLI refuses
  `model_reasoning_effort="minimal"` (`none`, `low`…`max`, larger models `ultra`).
- `recorded-401.jsonl` — **recorded** 2026-11-25 (task 293) with codex-cli 0.172.0 on the host, `CODEX_HOME` with a
  fake `auth.json` (tokens `mock`, no id_token — what the mock device login writes): WebSocket reconnects, a fallback
  error item, HTTPS reconnects, then a final `error` + `turn.failed` `unexpected status 401 Unauthorized: Missing
  bearer or basic authentication in header`. No credentials involved.

- `resume-not-found.txt` — **recorded** 2026-12-01 (task VM-252) with codex-cli 0.172.0:
  `codex exec resume --json <dummy thread id> -` prints no JSON, only this stderr line, and exits 1 before any model
  call. The node's output stream carries stderr too, so the adapter sees it as a plain line.
