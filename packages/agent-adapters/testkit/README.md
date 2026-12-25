# Provider test kit: mock `claude` / `codex` (SPEC §17.31, task 216)

Flag-compatible mock CLIs for running VibeMachine without provider subscriptions. They accept the argv the adapters
build (`src/claude.ts`, `src/codex.ts`), print the **same output formats** as the real CLIs (Claude
`--output-format stream-json`, Codex `exec --json`, modelled on `test/fixtures/*`), really execute tool calls in the
working directory, and exit with the real CLIs' codes. Plain Node 22, no build step; the only dependency is `yaml`.

## Running and installing

- Directly: `node testkit/mock-cli.mjs claude -p …` / `node testkit/mock-cli.mjs codex exec …`.
- As tool version `mock`: `node testkit/install.mjs <prefix> [claude] [codex] [--scenario <name|path>]` (or
  `installMockTools(prefix, { tools, scenario })` from `@vibem/agent-adapters/testkit`). It copies the kit plus `yaml`
  into `<prefix>/lib/vibem-mock/` and writes launchers `<prefix>/bin/claude` / `<prefix>/bin/codex` (npm-prefix
  layout). For a node data dir: `install.mjs <node-data>/tools/claude/mock claude` and point `current` at it. The copy
  is self-contained and relative, so it can be bind-mounted into a run container.
- `--version` prints `mock (Claude Code)` / `codex-cli mock`.

The node's test-only scripted replay mode (`VIBEM_TESTING=1` + `VIBEM_TEST_FAKE_RUNTIME=scripted`, task VM-1546)
installs the kit as tool version `mock` and plays `replay-dev` in dev runs (commit, push, `vibem task review`) and
`replay-test` in test runs (`vibem task verify`).

## Environment

| Variable               | Meaning                                                                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `VIBEM_MOCK_SCENARIO`  | Built-in scenario name (`scenarios/<name>.yaml`), a file path (`.yaml`/`.yml`/`.json` or containing `/`), or inline YAML/JSON. Default `happy`. |
| `VIBEM_MOCK_STATE_DIR` | Session state for resume. Default: `$CLAUDE_CONFIG_DIR` / `$CODEX_HOME` + `/mock-sessions`, else `~/.vibem-mock/<provider>`.                  |
| `VIBEM_MOCK_LOG`       | Append one JSON line per invocation/prompt (argv, cwd, session, prompt) for test assertions.                                                  |
| `VIBEM_MOCK_TIME_SCALE` | Factor for scenario `delay` steps (default `1`, real delays); e.g. `0.01` where a test checks output shape, not timing. |

## Behaviour

- **Claude**: needs `-p`; `--output-format stream-json` needs `--verbose` (like the CLI). With `--input-format
stream-json` every `user` message on stdin plays one turn and gets its own `result`; the process exits when stdin
  closes (steer/controllers). `--resume <id>` continues a known session (unknown → `No conversation found with session
ID: …`, exit 1). Text/json output formats print only the result. Unknown options → exit 1.
- **Codex**: `exec [resume <id>] … [-|PROMPT]`, prompt from stdin with `-`, `-C` changes directory, refuses a non-git
  directory without `--skip-git-repo-check`, `-o` writes the last message. Unknown options → exit 2. Sub-agents are
  flattened (Codex has none).
- Exit codes: 0 on success, 1 after a failed turn (limit, credits, auth, API error), the scenario's code on `crash`;
  `hang` only ends by a signal.

## Scenario DSL

```yaml
name: dev-session # optional
model: claude-haiku-5-5 # optional: model reported (default: from --model; claude aliases haiku/sonnet/opus)
session_id: fixed-id # optional: fixed session/thread id for new sessions
files: { note.txt: "hello\n" } # optional: workspace a new session starts with (relative paths; existing files kept)
turns: # one turn per prompt/message (resume continues with the next unplayed turn)
  - match: 'stop|steer' # optional regex (case-insensitive): preferred for a matching prompt
    steps: [...]
    usage: { input: 1200, output: 340, cache_read: 18000, cache_write: 600, reasoning: 0, cost_usd: 0.01 } # optional
    result: Summary text # optional (default: the last text)
# or `steps: [...]` at the top level for a single turn. After the last turn the mock answers "Done.".
```

Turn selection: the first unplayed turn whose `match` fits the prompt, else the first unplayed turn without `match`.

Steps (one key each; a bare string is `text`). Strings support `{{prompt}}`, `{{session}}`, `{{cwd}}`, `{{turn}}`,
`{{env.NAME}}` and `{{mcp}}` — the MCP servers the CLI was given (Claude `--mcp-config`, Codex `-c mcp_servers.<name>=…`),
sorted and comma-separated, `name!missing:VAR` when a variable the server needs is not in the CLI's env (task 292).

| Step                                                                             | Effect                                                    | Claude output                                                                      | Codex output                                                                       |
| -------------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `text: …`                                                                        | –                                                         | assistant text                                                                     | `agent_message`                                                                    |
| `thinking: …`                                                                    | –                                                         | `thinking` block                                                                   | `reasoning` item                                                                   |
| `shell: cmd` / `bash:` (or `{command, timeout_ms, description}`)                 | runs `/bin/sh -c` in cwd                                  | `Bash` tool_use + tool_result                                                      | `command_execution` started/completed (`bash -lc '…'`, output, exit code)          |
| `commit: msg`                                                                    | `git add -A && git commit -q -m msg`                      | `Bash`                                                                             | `command_execution`                                                                |
| `vibem: args`                                                                    | runs `vibem args`                                         | `Bash`                                                                             | `command_execution`                                                                |
| `write: {path, content}`                                                         | writes the file                                           | `Write`                                                                            | `file_change` add/update                                                           |
| `edit: {path, old, new, all}`                                                    | replaces text (error if not found / ambiguous)            | `Edit` (error → `is_error` result)                                                 | `file_change` update (`failed` on error)                                           |
| `read: path`                                                                     | reads the file                                            | `Read` (numbered lines)                                                            | `command_execution` `cat`                                                          |
| `mcp: {server, tool, args, result}`                                              | not executed                                              | `mcp__server__tool`                                                                | `mcp_tool_call`                                                                    |
| `subagent: {description, prompt, agent, model, steps, result}`                   | nested steps (no failures inside)                         | `Task` tool_use, nested messages with `parent_tool_use_id`, tool_result            | nested steps inline                                                                |
| `delay: ms`                                                                      | pause (slow output / stall that recovers)                 | –                                                                                  | –                                                                                  |
| `context: tokens`                                                                | a model call whose context is this big (VM-1679)          | assistant text whose `usage` reads `tokens` from the cache                         | –                                                                                  |
| `limit: {window, resets_in_minutes, resets_at, message}`                         | **ends the run**, exit 1                                  | `rate_limit_event` rejected + `rate_limit` error message + error result (429)      | `error` + `turn.failed` "You've hit your usage limit … try again in 1 hour …"      |
| `credits: {message}`                                                             | ends the run, exit 1                                      | `billing_error` "Credit balance is too low" + error result                         | "You exceeded your current quota …" `error` + `turn.failed`                        |
| `auth: invalid \| refresh_used`                                                  | ends the run, exit 1                                      | `authentication_failed` "… Please run /login" + error result                       | recorded sequence: reconnects, fallback item, "refresh token was already used" … |
| `error: message`                                                                 | ends the run, exit 1                                      | `server_error` message + error result                                              | `error` + `turn.failed`                                                            |
| `crash: code` / `{exit, stderr}`                                                 | stderr + exit code, no result                             |                                                                                    |                                                                                    |
| `interrupt: cmd` / `{command, exit}`                                             | ends the run mid tool use (VM-1774), exit 1               | `Bash` tool_use, then the `error_during_execution` result `[ede_diagnostic] … stop_reason=tool_use` | stderr + exit code, no result                                                      |
| `hang: true`                                                                     | no output, never exits (until a signal)                   |                                                                                    |                                                                                    |
| `huge: bytes` / `{bytes, as: tool \| text}`                                      | a tool result (default) or a text of that size            | one huge line                                                                      | one huge line                                                                      |
| `malformed: true \| line` / `raw: line`                                          | prints the line verbatim (default: a truncated JSON line) |                                                                                    |                                                                                    |

Usage: per turn, estimated from text lengths unless the turn has `usage`. Claude reports per-turn
`model_usage_since_last_result` and cumulative `modelUsage`/`total_cost_usd` (as the real CLI on resume). It prints the
`system init` line at the start of every turn.

Codex `turn.completed` reports the running total of the thread, over every resumed process (as the real CLI), and always
carries `cache_write_input_tokens` (`usage.cache_write`, counted inside `input_tokens`
like codex-cli ≥ 0.172 does).

## Record & replay (task 217)

`node testkit/mock-cli.mjs record --provider claude|codex [--cwd <dir>] [--name <name>] <transcript.jsonl|->` prints
the scenario of a recorded session (the fixture format: Claude stream-json / Codex `exec --json` lines); in code
`recordScenario(provider, lines, opts)` + `scenarioYaml()`. It records the session id, model, per-turn usage, text and
thinking, tool calls (Bash → `shell`, Write, Edit, Read, `mcp__…`, Task → `subagent`; Codex commands unwrapped from
`bash -lc '…'`, single-file `file_change` → `write`) and failures (limit with window/reset, credits, auth, API errors).
Paths below the session cwd (Claude: from `system/init`; Codex: `--cwd`, default `/workspace`) become relative; tool
calls outside it and events the DSL has no step for (other tools, todo lists, transient errors) are replayed as `raw`
lines. Tool effects the transcript shows become `files:` (files read or `cat`, the old text of an edit, a Codex
`update` of an existing file), so a replay in an empty directory sees the same workspace. A recording that ends
without a result ends with a `crash` step. Remove `session_id` when the scenario runs in parallel sessions.

`normaliseTranscript(provider, lines, { cwd })` reduces a transcript to what a replay must reproduce (event order,
texts, tool calls with inputs and results, failures, token usage; ids, timestamps, durations, costs and informational
events dropped, paths as `<cwd>/…`). `test/record.test.ts` records every fixture, replays it through the mock and
compares the normalised transcripts.

## Output schema and format-drift conformance (task 217)

`src/conformance.ts` (`OUTPUT_SCHEMAS`, `checkConformance(provider, lines)`, exported by `@vibem/agent-adapters`)
describes what the mocks emit and the adapters rely on: event types, discriminated variants (content blocks, item
types, system subtypes), required fields and their JSON types. Unknown types/variants, missing or retyped fields and
broken JSON objects are drift; extra fields and non-JSON lines are not. `src/conformance.test.ts` checks every fixture
(a re-recorded fixture with drift fails), `test/record.test.ts` the mock's own output. After a tool update the node runs
one cheap real call through it (`packages/node/src/conformance.ts`, SPEC §17.31).

## Built-in scenarios (`scenarios/`)

`happy` (default), `dev-session` (write + edit + commit, follow-up turn), `usage-limit`, `credits`, `auth-invalid`,
`crash`, `stall`, `noisy` (malformed line, 2 MB tool result, sub-agent), `steer` (second message with `match`).

Loop scenarios (task 218; they call `vibem`, so they need a run with the CLI and a master): `loop-dev` (takes the
next task, writes a non-empty `src/*.txt`, fixes empty ones, commits, `task review`, summary), `loop-dev-broken` (the
same with an empty file), `loop-test` (runs the sample project's `test.sh` and verifies or rejects the task), `loop-dev-batch` /
`loop-test-batch` (task 532: a dev run working through every ready task, a test run verifying the whole review queue),
`loop-dev-shared` (changes `src/shared.txt`, for a merge conflict), `loop-merge` (merges the conflicting run branch
named by the merge task, keeps both sides, `task review`), `loop-runaway` (files tasks in a loop until the run guard
stops it). The scenario suites `packages/master/test/scenarios*.e2e.test.ts` (`scenarios.e2e`, `scenarios-limits.e2e`,
`scenarios-batching.e2e`, …) run them against a real master and node (sessions as local processes,
`test/scenarios/world.ts`).

Conformance tests: `test/testkit.test.ts` (each fixture type and failure injection is parsed by the real adapters the
same way as the fixtures).
