/**
 * Provider adapter (SPEC §2 `packages/agent-adapters`, §6.1 step 5, §17.4): turns a run spec into the command line of
 * a provider CLI (Claude Code, Codex, the fake) and its output stream into normalised events. Adapters are pure:
 * the runtime executes the command; nothing here spends provider limits.
 */
import type { Extension } from './registry.js';

export interface ProviderAdapterCapabilities {
  /** Can resume a previous session (takeover, chats). */
  resume: boolean;
  /** Emits structured (JSON lines) output. */
  structuredOutput: boolean;
  /** Reports token usage per run/model call. */
  usage: boolean;
  /**
   * `usage` events carry the running total of the whole conversation, over every process that resumed it, not one
   * turn's (Codex, VM-2252): the master counts what each adds. Absent = per turn.
   */
  usageTotals?: boolean;
  /** Accepts an MCP server config. */
  mcp: boolean;
  /** Supports skills/plugins directories. */
  skills: boolean;
  /** Effort levels accepted by `effort`. */
  effortLevels: readonly string[];
}

export interface AgentRunSpec {
  runId: string;
  /** Assembled prompt (SPEC §6.3). */
  prompt: string;
  model: string;
  effort: string;
  /** Working directory inside the runtime (the run's worktree). */
  cwd: string;
  /** Session to resume (takeover/chat), if the adapter can. */
  resumeSessionId?: string;
  /** Claude: path of the generated `.mcp.json` inside the runtime (`--mcp-config`). */
  mcpConfigPath?: string;
  /** Claude: `mcp__<server>__<tool>` of MCP servers with a tool allowlist (`--allowedTools`). */
  allowedTools?: readonly string[];
  /** Claude: session-only plugin directories (`--plugin-dir`; the run's skills, task 145). */
  pluginDirs?: readonly string[];
  /** Codex: `-c key=value` config overrides (the run's `mcp_servers.<name>={…}`, task 292). */
  configOverrides?: readonly string[];
  /** Extra environment for the CLI (never secrets in logs). */
  env?: Readonly<Record<string, string>>;
  /** The CLI runs as root in its container (config `run_as: root`, task 139). */
  root?: boolean;
  /** Images attached to the prompt (task 537): Claude sends them as image blocks, Codex as `--image <path>`. */
  images?: readonly AgentImage[];
  /** The id of the prompt's message (task VM-3158, a UUID), reported back as `input_read`. */
  promptId?: string;
  /** Report the messages the session takes (`input_read`; interactive sessions, task VM-3158). */
  reportInput?: boolean;
}

/** An image the owner attached to a message (task 537). */
export interface AgentImage {
  /** `image/png`, `image/jpeg`, `image/gif` or `image/webp`. */
  mediaType: string;
  /** The bytes as base64. */
  data: string;
  /** Absolute path of the saved copy inside the runtime (the session workspace). */
  path: string;
}

export interface AgentCommand {
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  /** Written to stdin, then closed (prompts too long for argv) — unless `stdinOpen`. */
  stdin?: string;
  /**
   * Keep stdin open after `stdin` (task 316): the CLI takes more messages ({@link ProviderAdapter.steer}) and ends
   * when stdin closes; the node closes it once every message got its result.
   */
  stdinOpen?: boolean;
  /** Files the runtime writes before starting (path inside the runtime → content). */
  files?: Readonly<Record<string, string>>;
}

/** Normalised usage (SPEC §17.8). */
export interface AgentUsage {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  reasoning?: number;
  requests: number;
  cost_usd?: number;
}

/** One normalised event from the CLI output. */
export type AgentEvent =
  /**
   * `commands` = the session's own slash commands and skills when the provider lists them (task VM-80). Claude reports
   * the session at the start of every turn; the node sets `newProcess` on the first report of each CLI process (VM-2329).
   */
  | { kind: 'session'; sessionId: string; commands?: string[]; newProcess?: true }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; input?: unknown }
  | { kind: 'usage'; model: string; usage: AgentUsage }
  /**
   * Provisional usage of one model call while the turn runs (task VM-938; Claude assistant `message.usage`). The
   * provider repeats a call's usage on every line of that call, so `id` (the call) replaces an earlier report of the
   * same id within `stream` (the main session `''` or a sub-agent's tool call). The turn's `usage` events at its result
   * are the exact figures and replace every `usage_live` since the previous result.
   */
  | { kind: 'usage_live'; model: string; id: string; stream: string; usage: AgentUsage }
  /**
   * Usage limit hit (SPEC §6.4): structured where available; `resetAt` ISO time when known. `reason` tells a plan
   * window (`usage`, wait for the reset) from exhausted spend/credits (`credits`, account `exhausted`); default usage.
   */
  | { kind: 'limit'; resetAt?: string; message: string; reason?: 'usage' | 'credits' }
  /**
   * Account-wide limit windows the provider reported (task 528; Claude `rate_limit_event.unifiedWindows`): `utilization`
   * 0–1, `resetsAt` ISO. Sent on every report, not only when a limit is hit. `observedAt` (VM-2031): when the provider
   * reported them, for a report re-sent from a snapshot (Codex rollout lines); absent = now. A report older than an
   * account's limit cannot clear it.
   */
  | {
      kind: 'rate_windows';
      windows: { name: string; utilization: number; resetsAt?: string; status?: string; windowMinutes?: number }[];
      observedAt?: string;
    }
  | { kind: 'result'; ok: boolean; summary?: string }
  /** The CLI started summarising the session's context (task VM-77; Claude `system` status `compacting`). */
  | { kind: 'compacting' }
  /** The session took this message from its input (task VM-3158; Claude: `--replay-user-messages`). */
  | { kind: 'input_read'; id: string }
  /**
   * The context was compacted (task VM-77; Claude `compact_boundary`): `auto` near the window's end, `manual` on
   * `/compact`; `preTokens` = context size before it.
   */
  | { kind: 'compaction'; trigger: 'auto' | 'manual'; preTokens?: number }
  /**
   * The session's current context (task VM-78): `tokens` = the prompt of the latest model call plus its output (not the
   * cumulative usage), `window` = the model's context window when the provider reports it; either may be absent.
   */
  | { kind: 'context'; tokens?: number; window?: number; model?: string }
  /** `reason: 'auth'` = the account's login is unusable (expired/rotated token, bad key): re-login needed (task 41). */
  /**
   * `reason`: `auth` = the login failed; `resume_not_found` = a resume found no conversation with that id (the provider
   * lost the session, task VM-252) — nothing ran, the message never reached a model; `interrupted` = the turn ended
   * mid tool use (Claude `[ede_diagnostic] … stop_reason=tool_use`, VM-1774): the process was ended while it worked,
   * the conversation is intact and resumable.
   */
  | { kind: 'error'; message: string; reason?: 'auth' | 'resume_not_found' | 'interrupted' }
  /**
   * The owner (or a controller) acted on the running session (task 316): a steer message, or a manual control action
   * (pause, kill, limits, …). Written by the node into the run's transcript, not parsed from provider output.
   */
  | { kind: 'owner'; action: string; text: string; by?: string }
  /**
   * Background work the session started (task VM-240; Claude: Bash/Agent with `run_in_background`, Monitor). `id` = the
   * starting tool call's id (the notification names it too); `started` at the call, `running` once the CLI answered with
   * its task id and output file, then `completed`/`failed`/`killed` from the completion notification (`exitCode` of a
   * shell command when known). Providers without background work never emit it.
   */
  | {
      kind: 'background_task';
      id: string;
      status: BackgroundTaskStatus;
      tool?: string;
      taskId?: string;
      description?: string;
      command?: string;
      outputPath?: string;
      exitCode?: number;
      summary?: string;
    }
  /**
   * The session scheduled its own wake-up (task VM-240; Claude `ScheduleWakeup`): it ends the turn and the CLI starts
   * the next one after `delaySeconds`. `delaySeconds: null` = the wake-up was cancelled.
   */
  | { kind: 'wakeup_scheduled'; delaySeconds: number | null; reason?: string }
  /**
   * The session did not exit after its final result (task VM-966): leftover background commands keep the CLI alive.
   * `waiting` = the node stops it at `until` (ISO) unless it exits first; `killed` = the node stopped it and the
   * `commands` left. Written by the node into the run's transcript, not parsed from provider output.
   */
  | { kind: 'leftover'; state: 'waiting' | 'killed'; until: string; commands: string[] };

/** States of a session's background task (task VM-240). */
export const BACKGROUND_TASK_STATUSES = ['started', 'running', 'completed', 'failed', 'killed'] as const;
export type BackgroundTaskStatus = (typeof BACKGROUND_TASK_STATUSES)[number];

export interface ProviderAdapter extends Extension<ProviderAdapterCapabilities> {
  /** Provider id (`claude`, `codex`, `fake`). */
  readonly name: string;
  command(spec: AgentRunSpec): AgentCommand;
  /** Parses one output line; unknown lines → `[]` (never guesses from the agent's own prose). */
  parse(line: string): AgentEvent[];
  /**
   * A steer message as the stdin line the running CLI reads (task 316; sessions started with `stdinOpen`). Absent =
   * the provider takes no live input (Codex exec).
   */
  steer?(text: string, images?: readonly AgentImage[]): string;
  /**
   * A user message of an interactive session (task 359) as the stdin line the CLI reads, with attached images (task
   * 537); absent = no live input.
   */
  userMessage?(text: string, images?: readonly AgentImage[], id?: string): string;
}
