# opencode `run --format json` fixtures (task VM-1153)

All recorded with opencode 2.4.5 (`@opencode/cli-linux-x64`) against local fake providers on test ports; no real
provider was called and no credential is involved (the fake key is `x`). Command:
`opencode run --standalone --format json --auto --model fake/fake-coder [--session <id>]`, prompt on stdin, config in
`OPENCODE_CONFIG_CONTENT` (an `@ai-sdk/openai-compatible` provider `fake` at the fake's URL),
`OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_DISABLE_MODELS_FETCH=1`, `OPENCODE_DISABLE_PROJECT_CONFIG=1`.

- `recorded-tool-call.jsonl`, `recorded-resume.jsonl`, `recorded-429.jsonl` — **recorded** 2026-12-06 (VM-823
  research, `docs/research/vm-823/fixtures/opencode-run*.jsonl`) against `fake-openai.mjs`: a `shell` tool call, then
  text; the same session resumed with `--session`; every completion answering 429 (a `retry` event with
  `provider.rate-limit`, `retryAfterMs` and `nextRetryAt` — opencode keeps retrying by itself).
- `recorded-401.jsonl` — **recorded** 2026-12-07 (VM-1153) against a stub answering every call 401
  `invalid_api_key`: `step_start`, then `error` with `error.type` `provider.auth`, exit 1.
- `recorded-no-route.jsonl` — **recorded** 2026-12-07 (VM-1153) with `--model nope/none`: one `error` with
  `error.type` `provider.no-route` (`Model unavailable: nope/none`), exit 1.

Also checked on 2026-12-07: the prompt is read from stdin when no message argument is given (a 60 KB prompt reached
the provider), and `--session <id>` of an unknown id creates that session instead of failing (no "resume not found").
`--title <t>` on a new session saves opencode's own title-generation call (2 model requests instead of 3 for the
tool-call run above).
- `recorded-openrouter.jsonl` — **recorded** 2026-12-08 (VM-1313) with opencode 2.4.5's own `openrouter` provider
  (`provider.openrouter.options.baseURL` pointed at a fake OpenRouter on a test port, `OPENROUTER_API_KEY` set to a fake key,
  `--model openrouter/acme/unknown-model-1` declared under `provider.openrouter.models`): a `shell` tool call, then
  text; the fake's `usage.cost` (0.0123, OpenRouter's billed cost) comes back as each `step_finish`'s `cost`.
  Checked on the same day: opencode sends the key as `Authorization: Bearer`, asks `GET /api/v1/models/user` first
  (`OPENCODE_DISABLE_MODELS_FETCH` does not stop it), and when that list answers it allows only the models on it
  plus the ones declared in the config (an undeclared model it does not list → `provider.no-route`).
- `requests-openrouter-routing.json` — **recorded** 2026-12-08 (VM-1314): the chat-completions request bodies (JSON, not
  `.jsonl`: they are requests, not CLI output for the conformance check)
  (messages and tools left out, `prompt_cache_key` dropped) a fake OpenRouter received from opencode 2.4.5 with
  `provider.openrouter.options` = `{provider: {order: ["anthropic","google-vertex"], data_collection: "deny"}}`, then
  `{provider: {data_collection: "allow"}, preset: "coding"}`: opencode sends `options.provider` as the request's
  `provider` object and `options.preset` as its `preset`, unchanged.
