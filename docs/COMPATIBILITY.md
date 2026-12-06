# CLI and API compatibility

The `vibem` CLI is the primary interface of controllers and runs (decision VM-801), and scripts parse its output.
This page is the policy for changing it and the API behind it (task VM-862; recorded in `DECISIONS.md`).

## What is stable

- **`--json` output** of the commands below is a contract. It is the route's response (lists:
  `{items, next_cursor}`), versioned, with a JSON Schema baseline in `packages/cli/contracts/<command>.v<n>.json`:

  | Command | Contract | Schema |
  | --- | --- | --- |
  | `vibem task ls` | v1 | `task-ls.v1.json` |
  | `vibem task show` | v1 | `task-show.v1.json` |
  | `vibem task add` | v1 | `task-add.v1.json` |
  | `vibem task set` | v1 | `task-set.v1.json` |
  | `vibem run ls` | v1 | `run-ls.v1.json` |
  | `vibem run show` | v1 | `run-show.v1.json` |
  | `vibem inbox ls` | v1 | `inbox-ls.v1.json` |
  | `vibem inbox show` | v1 | `inbox-show.v1.json` |
  | `vibem memory search` | v1 | `memory-search.v1.json` |
  | `vibem memory add` | v1 | `memory-add.v1.json` |
  | `vibem node ls` | v1 | `node-ls.v1.json` |
  | `vibem node show` | v1 | `node-show.v1.json` |
  | `vibem config get` | v1 | `config-get.v1.json` |

  `packages/cli/test/json-contracts.e2e.test.ts` runs each command against a test master and checks the output
  against its schema, and fails when the schema stops being backward compatible with the baseline.
- **Allowed without notice (additive):** new fields, new enum values, new commands, options and routes, values that
  become narrower (a field that may be null is now always set). Consumers ignore unknown fields and tolerate
  unknown enum values.
- **Breaking:** a field removed or renamed, a field that may now be missing or null, a different type, a command,
  option or route removed or changed in meaning. A breaking change of a contract adds a new version
  (`task-ls.v2.json`) next to the old one, and the old shape stays available through the deprecation window.
- **Human output** (without `--json`) may change at any time. Scripts use `--json` (or `--fields`).
- **Messages on stderr** (hints, `more: --cursor …`, warnings) are for people and may change.
- **Exit codes:** 0 ok, 1 error from the master or the network, 2 usage error.

## Deprecation

- A deprecated CLI command, CLI option or API route carries a `Deprecation` entry (`packages/shared/src/deprecation.ts`):
  since version and date, removal version and date, and what to use instead.
- **Window:** at least **two releases and at least 60 days**, whichever ends later. A guard test refuses an entry
  with a shorter window.
- **Warnings:** the CLI prints `warning: deprecated: <what> — removed in v<x.y.z> on or after <date>; use <other>` on
  stderr whenever a deprecated command or option is used or it calls a deprecated route (stdout and `--json` stay
  clean). Help marks them. The master answers deprecated routes with `Deprecation: @<unix time>` (RFC 9745) and
  `Sunset: <date>` (RFC 8594) headers; OpenAPI marks them `deprecated: true` with `x-deprecation`; the MCP tool
  description starts with `DEPRECATED (removed in …; use …)`.
- Removal happens in the named release, not earlier, and not before the date.
- Every entry is listed below with its dates; a guard test (`packages/cli/src/deprecation.test.ts`) fails when the
  code and this list disagree.

## Current aliases and deprecations

| Deprecated | Kind | Since | Removed in | Not before | Use instead |
| --- | --- | --- | --- | --- | --- |
| `vibem pkg install` | command | 0.4.0 (2026-12-06) | 0.6.0 | 2027-02-04 | `vibem tool add` |
| `vibem pkg rm` | command | 0.4.0 (2026-12-06) | 0.6.0 | 2027-02-04 | `vibem tool rm` |

`pkg install|rm` edit the tool list since VM-874 (SPEC §17.32.1). The integrations migration (VM-819) will add its
aliases here.

Not deprecations (kept on purpose, no removal planned):

- `-p <slug>` on commands scoped by `--projects` (`secret set`, `account add|set`) means `--projects <slug>` (task 500).
- `-p` on commands addressed by an id is accepted and ignored (task 465) or names the project of a name (task 473).
- Guessed command words (task VM-807): `list` → `ls` in any group, `nodes`/`tasks`/`runs` → `node`/`task`/`run`,
  `scheduler [status]` → `run scheduler`, `pause` → `pause-point`, `revert` → `history revert`, `run transcript` →
  `run log`, `health` → `status`; `task ls --search` = `-q`, `--note` on task actions = `-m`. An alias never shadows
  a real command.
- Former names of renamed accounts, git providers, skills and MCP entries keep resolving for a while; the CLI prints a
  note to use the new name (tasks VM-46, VM-104). These are lookups, not interface aliases.
