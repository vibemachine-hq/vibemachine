/**
 * Codex adapter (SPEC §6.1 step 5, §6.4; task 38). Runs `codex exec --json` (or `codex exec resume <id> --json`) with
 * the prompt on stdin (`-`); output is one JSON event per line: `thread.started`, `turn.started`, `item.started` /
 * `item.updated` / `item.completed` (agent_message, reasoning, command_execution, file_change, mcp_tool_call,
 * web_search, todo_list, error), `turn.completed` (usage), `turn.failed`, `error`. Interrupt = the runtime's stop.
 *
 * MCP servers come as `-c mcp_servers.<name>={…}` overrides (`configOverrides`, rendered by `renderMcpConfig`, task
 * 292): `CODEX_HOME` is the account directory (its `auth.json`, task 41) and is never written by VibeMachine, and `-c`
 * works for `codex exec resume` too (which has no `--profile`). `mcpConfigPath` is not used by Codex.
 *
 * Limits: Codex reports them only as error text (`turn.failed` / `error`), so the text fallback runs on those error
 * messages only, never on agent messages. Transient `Reconnecting... n/5` errors and non-fatal error items are
 * dropped. The stream names no model: `usage` events carry `model: ''` = the run's model.
 */
import type { AgentCommand, AgentEvent, AgentRunSpec, AgentUsage, ProviderAdapter } from '@vibem/shared';
import { isAuthFailure, limitFromText } from './limits.js';

/**
 * `model_reasoning_effort` values of codex-cli 0.172 (task 38 smoke): models list `none`…`max`, the larger ones also
 * `ultra`; `minimal` is refused by the API and is accepted here as an alias of `none` for older configs.
 */
export const CODEX_EFFORT_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
const CODEX_EFFORT_ALIASES: Readonly<Record<string, (typeof CODEX_EFFORT_LEVELS)[number]>> = { minimal: 'none' };

export interface CodexAdapterOptions {
  /** CLI binary (default `codex`). */
  bin?: string;
  /** Clock for reset times in limit messages. */
  now?: () => Date;
}

type Json = Record<string, unknown>;

export class CodexAdapter implements ProviderAdapter {
  readonly name = 'codex';
  readonly capabilities = {
    resume: true,
    structuredOutput: true,
    usage: true,
    usageTotals: true, // `turn.completed.usage` of `exec resume` is the thread's total (VM-2252)
    mcp: true,
    skills: true, // $HOME/.agents/skills (verified with codex 0.172 `debug prompt-input`, task 145)
    effortLevels: CODEX_EFFORT_LEVELS,
  };
  private readonly bin: string;
  private readonly now: () => Date;

  constructor(opts: CodexAdapterOptions = {}) {
    this.bin = opts.bin ?? 'codex';
    this.now = opts.now ?? (() => new Date());
  }

  command(spec: AgentRunSpec): AgentCommand {
    const effort = CODEX_EFFORT_ALIASES[spec.effort] ?? spec.effort;
    if (!(CODEX_EFFORT_LEVELS as readonly string[]).includes(effort)) {
      throw new Error(`codex: unknown effort "${spec.effort}" (${CODEX_EFFORT_LEVELS.join(', ')})`);
    }
    const env: Record<string, string> = { ...spec.env };
    if (spec.mcpConfigPath) throw new Error('codex: MCP servers are passed as configOverrides, not a config file');
    const common = [
      // Attached images (task 537): the saved copies in the workspace (`exec` and `exec resume` both take `--image`).
      // First, so a flag always follows: `exec`'s `--image` takes several values and would swallow a session id.
      ...(spec.images ?? []).filter((img) => img.path).flatMap((img) => ['--image', img.path]),
      '--json',
      // Runs are sandboxed by their container; Codex's own sandbox (landlock/seccomp) does not nest in Docker. The
      // flag works the same as container root (`spec.root`, task 139): Codex needs no extra marker.
      '--dangerously-bypass-approvals-and-sandbox',
      '--skip-git-repo-check',
      '-m',
      spec.model,
      '-c',
      `model_reasoning_effort="${effort}"`,
      ...(spec.configOverrides ?? []).flatMap((o) => ['-c', o]),
    ];
    const argv = spec.resumeSessionId
      ? [this.bin, 'exec', 'resume', ...common, spec.resumeSessionId, '-']
      : [this.bin, 'exec', ...common, '--color', 'never', '-C', spec.cwd, '-'];
    return { argv, env, stdin: spec.prompt };
  }

  parse(line: string): AgentEvent[] {
    const ev = parseJson(line);
    if (!ev) {
      // `codex exec resume <id>` of a thread it has no rollout for (task VM-252; Codex 0.172: plain stderr
      // `Error: thread/resume: thread/resume failed: no rollout found for thread id <id> (code -32600)`, exit 1).
      return /no rollout found for thread id/i.test(line)
        ? [{ kind: 'error', message: line.trim().slice(0, 2000), reason: 'resume_not_found' }]
        : [];
    }
    switch (ev.type) {
      case 'thread.started':
        return typeof ev.thread_id === 'string' ? [{ kind: 'session', sessionId: ev.thread_id }] : [];
      case 'item.started':
      case 'item.completed':
        return this.item(ev.type, obj(ev.item));
      case 'turn.completed':
        return [...usageOf(obj(ev.usage)), { kind: 'result', ok: true }];
      case 'turn.failed': {
        const message = str(obj(ev.error)?.message) || 'turn failed';
        return [this.errorOrLimit(message), { kind: 'result', ok: false, summary: message }];
      }
      case 'error': {
        const message = str(ev.message);
        // Transport retries the CLI handles itself; the final failure arrives as turn.failed.
        if (!message || /^Reconnecting\.\.\./.test(message)) return [];
        return [this.errorOrLimit(message)];
      }
      default:
        return [];
    }
  }

  /** Tool calls are reported when they start (live view); messages and file changes when completed. */
  private item(type: string, item: Json | null): AgentEvent[] {
    if (!item) return [];
    const started = type === 'item.started';
    switch (item.type) {
      case 'agent_message': {
        const text = str(item.text);
        return !started && text.trim() ? [{ kind: 'text', text }] : [];
      }
      case 'command_execution':
        return started ? [{ kind: 'tool', name: 'shell', input: { command: item.command } }] : [];
      case 'mcp_tool_call':
        return started
          ? [{ kind: 'tool', name: `mcp__${str(item.server)}__${str(item.tool)}`, input: item.arguments }]
          : [];
      case 'file_change':
        return started ? [] : [{ kind: 'tool', name: 'apply_patch', input: { changes: item.changes } }];
      case 'web_search':
        return started ? [] : [{ kind: 'tool', name: 'web_search', input: { query: item.query } }];
      default:
        // reasoning, todo_list, non-fatal error items (e.g. transport fallback warnings).
        return [];
    }
  }

  private errorOrLimit(message: string): AgentEvent {
    const hit = limitFromText(message, this.now());
    if (hit) return { kind: 'limit', message, ...hit };
    return isAuthFailure(message) ? { kind: 'error', message, reason: 'auth' } : { kind: 'error', message };
  }
}

/**
 * OpenAI usage counts cached input (and cache writes, `cache_write_input_tokens` since codex-cli 0.172) inside
 * `input_tokens` and reasoning inside `output_tokens`; the normalised schema (SPEC §17.8) keeps uncached input, cache
 * reads and cache writes apart, like Claude's.
 */
function usageOf(u: Json | null): AgentEvent[] {
  return u ? [{ kind: 'usage', model: '', usage: codexUsage(u) }] : [];
}

/**
 * One Codex token usage object (`turn.completed.usage`, or a rollout `token_count`'s `last_token_usage`, VM-1984) in
 * the normalised schema: cached input and cache writes apart from uncached input, reasoning kept as its own figure.
 */
export function codexUsage(u: Record<string, unknown>): AgentUsage {
  const input = num(u.input_tokens);
  const cached = Math.min(num(u.cached_input_tokens), input);
  const written = Math.min(num(u.cache_write_input_tokens), input - cached);
  const reasoning = num(u.reasoning_output_tokens);
  return {
    input: input - cached - written,
    output: num(u.output_tokens),
    cache_read: cached,
    cache_write: written,
    requests: 1,
    ...(reasoning > 0 ? { reasoning } : {}),
  };
}

function parseJson(line: string): Json | null {
  const t = line.trim();
  if (!t.startsWith('{')) return null;
  try {
    return obj(JSON.parse(t));
  } catch {
    return null;
  }
}

function obj(v: unknown): Json | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}
