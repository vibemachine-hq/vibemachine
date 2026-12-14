# Claude Code stream-json fixtures (task 37)

- `tool-call.jsonl`, `resume.jsonl` — **recorded** 2026-11-25 with Claude Code 2.1.332 in `vibemachine-run:dev`
  (`claude -p --input-format stream-json --output-format stream-json --verbose --model haiku --effort low`; the second
  run with `--resume <session id>`). Sanitised: host paths → `/workspace` and `/home/vibem`, `credential_expires_at`
  removed, long lists in `init` cut to 3 entries.
- `usage-limit.jsonl`, `credits.jsonl`, `limit-in-prose.jsonl` — **synthetic**, written in the recorded event shapes
  (a real limit hit cannot be recorded on demand): `rate_limit_event` with `status: "rejected"`, an assistant message
  with `error: "rate_limit"` / `"billing_error"` and an error result; and a successful run whose own prose mentions
  limits (must not count).
- `weekly-limit.jsonl` — **synthetic** (task VM-738), same shapes as `usage-limit.jsonl` for a weekly limit days away:
  the `rate_limit_event` also carries `unifiedWindows` (`seven_day` at 100 %, `rejected`) and the message gives a
  calendar date (`resets Dec 6, 9am (UTC)`), as Claude Code prints it when the reset is not today.
- `five-hour-limit.jsonl` — **synthetic** (task VM-1795), the shape of 14 live dev runs (2026-12-09/10): Claude
  Code's current wording `You've hit your 5-hour limit · resets 7pm (UTC)` in the `rate_limit` assistant message and
  the error result, with no `rate_limit_event`, so the text is the only source of the reset.
- `compaction.jsonl` — **synthetic** (task VM-77; a compaction needs a ~150k-token session, too costly to record on
  demand), built from the recorded `init`/`assistant`/`result` lines plus the Claude Code SDK's documented system
  events: `status` (`status: "compacting"`, then `null`) around a `compact_boundary` with
  `compact_metadata {trigger, pre_tokens}` — once `auto` between two turns, once `manual` (`/compact`).
- `background.jsonl` — **synthetic** (task VM-240), built from a real Claude Code 2.1.332 session (its local session
  log, 2026-12-01): a `Bash` call with `run_in_background`, the CLI's real tool result ("Command running in background
  with ID: … Output is being written to: …"), a `ScheduleWakeup` call, the turn's result, then the real
  `<task-notification>` block (task id, tool-use id, output file, status, summary with the exit code) delivered as a
  `user` message and the next turn. The stream-json wrapper of the notification was not recorded; the adapter searches
  every string of non-assistant lines for the block, so the wrapper does not matter. The agent's own text mentioning
  `<task-notification>` must not count.
- `monitor.jsonl` — **synthetic** (task VM-387), with the tool results and `<task-notification>` texts verbatim from
  a real Claude Code 2.1.333 session (2026-12-04: one Monitor whose command exits, one that expires after 4 s): the
  tool result "Monitor started (task <id>, expires in …)", one notification per event (`task-id`, `summary`
  `Monitor event: "…"`, `<event>`; no tool-use id, no status), the end (`status completed`, "… stream ended") and the
  expiry (an event `[Monitor expired after 4s with 1 event delivered. …]`). In the session log they came as queued
  commands; the stream-json wrapper is a `user` message here (the adapter searches every non-assistant string).
- `resume-not-found.jsonl` — **recorded** 2026-12-01 (task VM-252) with Claude Code 2.1.333:
  `claude -p --resume 00000000-0000-4000-8000-000000000000 --output-format stream-json --verbose "hi"` — the CLI finds
  no conversation and answers with one error `result` (`errors: ["No conversation found with session ID: …"]`, also
  on stderr), exit 1, before any model call. The session id is a dummy.
- `interrupted.jsonl` — **synthetic** (task VM-1774), in the shape of run 01M9GB0D's raw transcript as task VM-1501
  read it (Claude Code 2.1.337): an `Agent` call backgrounded by default (`system` `task_started` with
  `is_backgrounded: true`), the turn's `success` result, the `task_notification` that wakes the CLI, the new turn's
  text and a `Bash` call, then the CLI ended mid tool use: an `error_during_execution` result with
  `stop_reason: "tool_use"` and `errors: ["[ede_diagnostic] result_type=user last_content_type=n/a
  stop_reason=tool_use"]` (verbatim from the four failed runs). The session id is a dummy.
