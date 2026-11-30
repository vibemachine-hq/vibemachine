# Claude Code stream-json fixtures (task 37)

- `tool-call.jsonl`, `resume.jsonl` — **recorded** 2026-11-25 with Claude Code 2.1.332 in `vibemachine-run:dev`
  (`claude -p --input-format stream-json --output-format stream-json --verbose --model haiku --effort low`; the second
  run with `--resume <session id>`). Sanitised: host paths → `/workspace` and `/home/vibem`, `credential_expires_at`
  removed, long lists in `init` cut to 3 entries.
- `usage-limit.jsonl`, `credits.jsonl`, `limit-in-prose.jsonl` — **synthetic**, written in the recorded event shapes
  (a real limit hit cannot be recorded on demand): `rate_limit_event` with `status: "rejected"`, an assistant message
  with `error: "rate_limit"` / `"billing_error"` and an error result; and a successful run whose own prose mentions
  limits (must not count).
- `compaction.jsonl` — **synthetic** (task VM-77; a compaction needs a ~150k-token session, too costly to record on
  demand), built from the recorded `init`/`assistant`/`result` lines plus the Claude Code SDK's documented system
  events: `status` (`status: "compacting"`, then `null`) around a `compact_boundary` with
  `compact_metadata {trigger, pre_tokens}` — once `auto` between two turns, once `manual` (`/compact`).
