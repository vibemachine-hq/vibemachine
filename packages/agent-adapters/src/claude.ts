/**
 * Claude Code adapter (SPEC §6.1 step 5, §6.4; task 37). Runs `claude -p` with stream-json in and out: the prompt is
 * one `user` message on stdin, which stays open for steer messages (task 316) — the node closes it once every message
 * got its `result`, so the CLI exits after the last turn; the output is one JSON event per line. Interrupt = the runtime's stop (SIGINT, then kill after the grace period).
 *
 * Parsing is stateless per line. Usage limits are detected structurally — a `rate_limit_event` with status
 * `rejected`, an assistant message carrying `error: "rate_limit" | "billing_error"` — and by text only in messages
 * that are errors (an error result or an assistant error message), never in the agent's own prose. A limit may be
 * reported by more than one line of the same turn; consumers treat `limit` events as idempotent.
 */
import type { AgentCommand, AgentEvent, AgentImage, AgentRunSpec, AgentUsage, ProviderAdapter } from '@vibem/shared';
import { isAuthFailure, limitFromText } from './limits.js';

export const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export interface ClaudeAdapterOptions {
  /** CLI binary (default `claude`). */
  bin?: string;
  /** Clock for reset times printed as wall-clock text ("resets 3:30pm"). */
  now?: () => Date;
}

type Json = Record<string, unknown>;

export class ClaudeCodeAdapter implements ProviderAdapter {
  readonly name = 'claude';
  readonly capabilities = {
    resume: true,
    structuredOutput: true,
    usage: true,
    mcp: true,
    skills: true,
    effortLevels: CLAUDE_EFFORT_LEVELS,
  };
  private readonly bin: string;
  private readonly now: () => Date;

  constructor(opts: ClaudeAdapterOptions = {}) {
    this.bin = opts.bin ?? 'claude';
    this.now = opts.now ?? (() => new Date());
  }

  command(spec: AgentRunSpec): AgentCommand {
    if (!(CLAUDE_EFFORT_LEVELS as readonly string[]).includes(spec.effort)) {
      throw new Error(`claude: unknown effort "${spec.effort}" (${CLAUDE_EFFORT_LEVELS.join(', ')})`);
    }
    const argv = [
      this.bin,
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      spec.model,
      '--effort',
      spec.effort,
      // Runs are sandboxed in their container; there is nobody to answer permission prompts.
      '--permission-mode',
      'bypassPermissions',
      // Only the MCP servers VibeMachine rendered for this run (task 40), never ones from the repo or home.
      ...(spec.mcpConfigPath ? ['--mcp-config', spec.mcpConfigPath] : []),
      '--strict-mcp-config',
      ...(spec.allowedTools?.length ? ['--allowedTools', spec.allowedTools.join(',')] : []),
      // The run's skills as a session-only plugin (task 145): nothing is written into the account dir or the repo.
      ...(spec.pluginDirs ?? []).flatMap((dir) => ['--plugin-dir', dir]),
      ...(spec.resumeSessionId ? ['--resume', spec.resumeSessionId] : []),
    ];
    const message = { type: 'user', message: { role: 'user', content: userContent(spec.prompt, spec.images) } };
    // As root Claude Code refuses to skip permissions unless told it is in a sandbox; the container is one (task 139).
    const env = { ...spec.env, ...(spec.root ? { IS_SANDBOX: '1' } : {}) };
    // stdin stays open for steer messages (task 316); the node closes it when every message got its result.
    return { argv, env, stdin: `${JSON.stringify(message)}\n`, stdinOpen: true };
  }

  /** A user message of an interactive session (task 359): a plain stream-json `user` message. */
  userMessage(text: string, images?: readonly AgentImage[]): string {
    return `${JSON.stringify({ type: 'user', message: { role: 'user', content: userContent(text, images) } })}\n`;
  }

  /** A steer message (task 316): one more stream-json `user` message, marked as the owner's. */
  steer(text: string, images?: readonly AgentImage[]): string {
    const content = `[Message from the owner while you work — take it into account from now on]\n${text}`;
    return `${JSON.stringify({ type: 'user', message: { role: 'user', content: userContent(content, images) } })}\n`;
  }

  parse(line: string): AgentEvent[] {
    const ev = parseJson(line);
    if (!ev) return [];
    switch (ev.type) {
      case 'system':
        return this.system(ev);
      case 'assistant':
        return this.assistant(ev);
      case 'rate_limit_event':
        return this.rateLimit(ev);
      case 'result':
        return this.result(ev);
      default:
        // user (tool results echoed back), stream_event (partials), control messages: nothing to normalise.
        return [];
    }
  }

  /**
   * `init` → the session id. Context compaction (task VM-77): `status` with `status: "compacting"` while the CLI
   * summarises the context (auto near the window's end, or `/compact`), then `compact_boundary` with
   * `compact_metadata {trigger: auto|manual, pre_tokens}` once it is done. Other system events carry nothing to show.
   */
  private system(ev: Json): AgentEvent[] {
    switch (ev.subtype) {
      case 'init': {
        if (typeof ev.session_id !== 'string') return [];
        // The session's slash commands and skills (task VM-80: listed as agent commands in the composer).
        const commands = Array.isArray(ev.slash_commands)
          ? ev.slash_commands
              .filter((c): c is string => typeof c === 'string' && /^[\w:.-]{1,80}$/.test(c))
              .slice(0, 200)
          : [];
        return [{ kind: 'session', sessionId: ev.session_id, ...(commands.length ? { commands } : {}) }];
      }
      case 'status':
        return ev.status === 'compacting' ? [{ kind: 'compacting' }] : [];
      case 'compact_boundary': {
        const meta = obj(ev.compact_metadata);
        const trigger = meta?.trigger === 'manual' ? 'manual' : 'auto';
        const pre = typeof meta?.pre_tokens === 'number' && meta.pre_tokens >= 0 ? Math.round(meta.pre_tokens) : null;
        return [{ kind: 'compaction', trigger, ...(pre !== null ? { preTokens: pre } : {}) }];
      }
      default:
        return [];
    }
  }

  private assistant(ev: Json): AgentEvent[] {
    const message = obj(ev.message);
    const content = Array.isArray(message?.content) ? (message.content as unknown[]) : [];
    const text = content
      .map(obj)
      .filter((c) => c?.type === 'text' && typeof c.text === 'string')
      .map((c) => c!.text as string)
      .join('\n');
    if (typeof ev.error === 'string') {
      // An API error rendered as an assistant message by the CLI: never the agent's prose.
      if (ev.error === 'rate_limit') return [this.limit(text || 'usage limit reached', 'usage')];
      if (ev.error === 'billing_error') return [this.limit(text || 'credit balance exhausted', 'credits')];
      const fromText = this.limitFromText(text);
      if (fromText) return [fromText];
      return [errorEvent(`${ev.error}: ${text}`.trim(), ev.error === 'authentication_failed')];
    }
    const out: AgentEvent[] = [];
    for (const raw of content) {
      const c = obj(raw);
      if (c?.type === 'text' && typeof c.text === 'string' && c.text.trim()) out.push({ kind: 'text', text: c.text });
      else if (c?.type === 'tool_use' && typeof c.name === 'string') {
        out.push({ kind: 'tool', name: c.name, input: c.input });
      }
    }
    // The session's current context (task VM-78): this call's prompt (uncached + cache read + cache write) and its
    // output. Sub-agent calls (`parent_tool_use_id`) have their own context and do not count.
    const usage = obj(message?.usage);
    if (usage && !ev.parent_tool_use_id) {
      const tokens =
        num(usage.input_tokens) +
        num(usage.cache_read_input_tokens) +
        num(usage.cache_creation_input_tokens) +
        num(usage.output_tokens);
      if (tokens > 0) {
        out.push({
          kind: 'context',
          tokens,
          ...(typeof message?.model === 'string' ? { model: message.model } : {}),
        });
      }
    }
    return out;
  }

  private rateLimit(ev: Json): AgentEvent[] {
    const info = obj(ev.rate_limit_info);
    const out: AgentEvent[] = [];
    // Account-wide windows (task 528): reported on every event, including use outside VibeMachine.
    const unified = obj(info?.unifiedWindows);
    const windows = Object.entries(unified ?? {}).flatMap(([name, raw]) => {
      const w = obj(raw);
      if (!w || typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) return [];
      return [
        {
          name,
          utilization: Math.max(0, w.utilization),
          ...(typeof w.resetsAt === 'number' ? { resetsAt: new Date(w.resetsAt * 1000).toISOString() } : {}),
          ...(typeof w.status === 'string' ? { status: w.status } : {}),
        },
      ];
    });
    if (windows.length > 0) out.push({ kind: 'rate_windows', windows });
    if (info?.status !== 'rejected') return out;
    const resetAt = typeof info.resetsAt === 'number' ? new Date(info.resetsAt * 1000).toISOString() : undefined;
    const window = typeof info.rateLimitType === 'string' ? ` (${info.rateLimitType})` : '';
    out.push({
      kind: 'limit',
      message: `usage limit reached${window}`,
      reason: 'usage',
      ...(resetAt ? { resetAt } : {}),
    });
    return out;
  }

  private result(ev: Json): AgentEvent[] {
    const out: AgentEvent[] = [...usageOf(ev), ...windowOf(ev)];
    const isError = ev.is_error === true || (typeof ev.subtype === 'string' && ev.subtype !== 'success');
    const summary = typeof ev.result === 'string' ? ev.result : undefined;
    if (isError) {
      const errors = Array.isArray(ev.errors) ? ev.errors.filter((e) => typeof e === 'string') : [];
      const message = [summary, ...errors].filter(Boolean).join('\n') || String(ev.subtype ?? 'error');
      out.push(this.limitFromText(message) ?? errorEvent(message));
    }
    out.push({ kind: 'result', ok: !isError, ...(summary !== undefined ? { summary } : {}) });
    return out;
  }

  /** Text fallback, only ever called for error messages. */
  private limitFromText(text: string): AgentEvent | null {
    const hit = limitFromText(text, this.now());
    return hit ? { kind: 'limit', message: text, ...hit } : null;
  }

  private limit(message: string, reason: 'usage' | 'credits'): AgentEvent {
    const hit = limitFromText(message, this.now());
    return { kind: 'limit', message, reason, ...(hit?.resetAt ? { resetAt: hit.resetAt } : {}) };
  }
}

/**
 * Content of a stream-json `user` message: the plain text, or with attached images (task 537) a text block followed by
 * one base64 `image` block per image (the Messages API shape the CLI passes on).
 */
export function userContent(text: string, images?: readonly AgentImage[]): string | Json[] {
  if (!images?.length) return text;
  return [
    ...(text ? [{ type: 'text', text }] : []),
    ...images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } })),
  ];
}

/**
 * Usage of this turn per model. `total_cost_usd`/`modelUsage` are cumulative over a resumed session, so the
 * per-turn `model_usage_since_last_result` wins when present (seen in Claude Code 2.1.332). The turn count goes to
 * the model with the most output (the main model; others are sub-agent/background calls).
 */
function usageOf(ev: Json): AgentEvent[] {
  const per = obj(ev.model_usage_since_last_result) ?? obj(ev.modelUsage);
  if (!per) return [];
  const entries = Object.entries(per)
    .map(([model, raw]) => [model, obj(raw) ?? {}] as const)
    .filter(([model]) => model !== '<synthetic>');
  if (entries.length === 0) return [];
  const turns = typeof ev.num_turns === 'number' ? ev.num_turns : 0;
  const main = entries.reduce((a, b) => (num(b[1].outputTokens) > num(a[1].outputTokens) ? b : a))[0];
  return entries.map(([model, u]) => {
    const usage: AgentUsage = {
      input: num(u.inputTokens),
      output: num(u.outputTokens),
      cache_read: num(u.cacheReadInputTokens),
      cache_write: num(u.cacheCreationInputTokens),
      requests: model === main ? turns : 0,
      ...(num(u.thinkingTokens) > 0 ? { reasoning: num(u.thinkingTokens) } : {}),
      ...(typeof u.costUSD === 'number' ? { cost_usd: u.costUSD } : {}),
    };
    return { kind: 'usage', model, usage } satisfies AgentEvent;
  });
}

/**
 * The main model's context window (task VM-78): `modelUsage.<model>.contextWindow` of the result (recorded with Claude
 * Code 2.1.332: 1000000 for claude-haiku-5-5); the main model is the one with the most output.
 */
function windowOf(ev: Json): AgentEvent[] {
  const per = obj(ev.modelUsage);
  if (!per) return [];
  let best: { model: string; out: number; window: number } | null = null;
  for (const [model, raw] of Object.entries(per)) {
    const m = obj(raw);
    const window = num(m?.contextWindow);
    if (window <= 0) continue;
    const out = num(m?.outputTokens);
    if (!best || out > best.out) best = { model, out, window };
  }
  return best ? [{ kind: 'context', window: best.window, model: best.model }] : [];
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

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** An error event; login failures carry `reason: 'auth'` (task 41). */
function errorEvent(message: string, auth = false): AgentEvent {
  return auth || isAuthFailure(message) ? { kind: 'error', message, reason: 'auth' } : { kind: 'error', message };
}
