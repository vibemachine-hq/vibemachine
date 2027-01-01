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
import type {
  AgentCommand,
  AgentEvent,
  AgentImage,
  AgentRunSpec,
  AgentUsage,
  BackgroundTaskStatus,
  ProviderAdapter,
} from '@vibem/shared';
import { isAuthFailure, limitFromText, throttleReset } from './limits.js';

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
  /**
   * Recent foreground Bash calls by tool-use id (task VM-966): one that outlives its timeout is moved to the background
   * by the CLI, and its job then needs the command. Ids are unique across runs, so one map serves every run; bounded.
   */
  private readonly shellCalls = new Map<string, { command?: string; description?: string }>();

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
      ...(spec.reportInput ? ['--replay-user-messages'] : []),
      ...(spec.allowedTools?.length ? ['--allowedTools', spec.allowedTools.join(',')] : []),
      // The run's skills as a session-only plugin (task 145): nothing is written into the account dir or the repo.
      ...(spec.pluginDirs ?? []).flatMap((dir) => ['--plugin-dir', dir]),
      ...(spec.resumeSessionId ? ['--resume', spec.resumeSessionId] : []),
    ];
    const message = {
      type: 'user',
      message: { role: 'user', content: userContent(spec.prompt, spec.images) },
      ...(spec.promptId ? { uuid: spec.promptId } : {}),
    };
    // As root Claude Code refuses to skip permissions unless told it is in a sandbox; the container is one (task 139).
    const env = { ...spec.env, ...(spec.root ? { IS_SANDBOX: '1' } : {}) };
    // stdin stays open for steer messages (task 316); the node closes it when every message got its result.
    return { argv, env, stdin: `${JSON.stringify(message)}\n`, stdinOpen: true };
  }

  /**
   * A user message of an interactive session (task 359): a plain stream-json `user` message. With an `id` the CLI skips
   * one it has already (task VM-3158).
   */
  userMessage(text: string, images?: readonly AgentImage[], id?: string): string {
    const message = { role: 'user', content: userContent(text, images) };
    return `${JSON.stringify({ type: 'user', message, ...(id ? { uuid: id } : {}) })}\n`;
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
      case 'user':
        // The CLI took a message from its input (`--replay-user-messages`, task VM-3158).
        if (ev.isReplay === true) return typeof ev.uuid === 'string' ? [{ kind: 'input_read', id: ev.uuid }] : [];
        return [...backgroundResults(ev, this.shellCalls), ...taskNotifications(ev)];
      case 'stream_event':
        // Partial messages: nothing to normalise.
        return [];
      default:
        // Other CLI messages (queued commands, control messages): only background-task completions (task VM-240).
        return taskNotifications(ev);
    }
  }

  /** Remembers a Bash call's command for a later "moved to the background" answer (task VM-966). */
  private noteShellCall(id: string, input: Json | null): void {
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.slice(0, 2000) : undefined);
    const command = str(input?.command);
    const description = str(input?.description);
    this.shellCalls.set(id, { ...(command ? { command } : {}), ...(description ? { description } : {}) });
    if (this.shellCalls.size > SHELL_CALLS_KEPT) this.shellCalls.delete(this.shellCalls.keys().next().value!);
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
      case 'task_started':
      case 'task_notification':
        return systemTask(ev);
      default:
        // A queued background-task notification (task VM-240), whatever system message carries it.
        return taskNotifications(ev);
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
      if (ev.error === 'rate_limit') {
        // Every HTTP 429 has this kind: a used-up plan window says so (or comes as a `rate_limit_event`), any other is a
        // short throttle, whatever its words (VM-2334).
        const message = text || 'usage limit reached';
        const resetAt = limitFromText(message, this.now()) ? undefined : throttleReset(message, this.now());
        return [resetAt ? { kind: 'limit', message, reason: 'usage', resetAt } : this.limit(message, 'usage')];
      }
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
        out.push(...backgroundCall(c.name, typeof c.id === 'string' ? c.id : null, obj(c.input)));
        if (c.name === 'Bash' && typeof c.id === 'string') this.noteShellCall(c.id, obj(c.input));
      }
    }
    // The session's current context (task VM-78): this call's prompt (uncached + cache read + cache write) and its
    // output. Sub-agent calls (`parent_tool_use_id`) have their own context and do not count.
    const usage = obj(message?.usage);
    // Live usage of this call (task VM-938), sub-agents included: replaced by the exact figures at the turn's result.
    const live = liveUsageOf(ev, message, usage);
    if (live) out.push(live);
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
 * Provisional usage of one assistant call (task VM-938): `message.usage` of the line, keyed by the message id (the
 * CLI writes one line per content block, each with the call's usage so far). Synthetic messages (`<synthetic>`, the
 * CLI's own notes) and lines without an id or tokens give nothing.
 */
function liveUsageOf(ev: Json, message: Json | null, usage: Json | null): AgentEvent | null {
  if (!usage || typeof message?.id !== 'string' || !message.id) return null;
  const model = typeof message.model === 'string' ? message.model : '';
  if (model === '<synthetic>') return null;
  const u: AgentUsage = {
    input: num(usage.input_tokens),
    output: num(usage.output_tokens),
    cache_read: num(usage.cache_read_input_tokens),
    cache_write: num(usage.cache_creation_input_tokens),
    requests: 1,
  };
  if (u.input + u.output + u.cache_read + u.cache_write === 0) return null;
  const stream = typeof ev.parent_tool_use_id === 'string' ? ev.parent_tool_use_id : '';
  return { kind: 'usage_live', model, id: message.id, stream, usage: u };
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

/** Tools whose call runs in the background (task VM-240): Monitor always, Bash and Agent/Task with `run_in_background`. */
function backgroundCall(name: string, id: string | null, input: Json | null): AgentEvent[] {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.slice(0, 2000) : undefined);
  if (name === 'ScheduleWakeup') {
    if (input?.stop === true) return [{ kind: 'wakeup_scheduled', delaySeconds: null }];
    const delay = typeof input?.delaySeconds === 'number' ? input.delaySeconds : null;
    if (delay === null || !Number.isFinite(delay)) return [];
    const reason = str(input?.reason);
    return [{ kind: 'wakeup_scheduled', delaySeconds: Math.max(0, Math.round(delay)), ...(reason ? { reason } : {}) }];
  }
  const background =
    name === 'Monitor' ||
    ((name === 'Bash' || name === 'Agent' || name === 'Task') && input?.run_in_background === true);
  if (!background || !id) return [];
  const description = str(input?.description);
  const command = str(input?.command) ?? str(input?.prompt);
  return [
    {
      kind: 'background_task',
      id,
      status: 'started',
      tool: name,
      ...(description ? { description } : {}),
      ...(command ? { command } : {}),
    },
  ];
}

/**
 * The CLI's own task events (task VM-1501, Claude Code 2.1.337 stream-json): `task_started` {task_id, tool_use_id,
 * description, is_backgrounded, task_type} and `task_notification` {task_id, tool_use_id, status, summary,
 * output_file}. Subagents run in the background by default now — the Agent call has no `run_in_background` — so a
 * backgrounded task start is a job, and its notification ends it. A foreground task (is_backgrounded not true) is no
 * job: its tool call's result ends it within the turn.
 */
function systemTask(ev: Json): AgentEvent[] {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 2000) : undefined);
  const taskId = str(ev.task_id);
  const id = str(ev.tool_use_id) ?? taskId;
  if (!id) return [];
  const description = str(ev.description);
  if (ev.subtype === 'task_started') {
    if (ev.is_backgrounded !== true) return [];
    const agent = ev.task_type === 'local_agent' || typeof ev.subagent_type === 'string';
    return [
      {
        kind: 'background_task',
        id,
        status: 'started',
        ...(agent ? { tool: 'Agent' } : {}),
        ...(taskId ? { taskId } : {}),
        ...(description ? { description } : {}),
      },
    ];
  }
  const raw = (str(ev.status) ?? 'completed').toLowerCase();
  // Still going (a progress-like status): not an end.
  if (raw === 'running' || raw === 'pending' || raw === 'started') return [];
  const status: BackgroundTaskStatus =
    raw === 'killed' || raw === 'stopped' || raw === 'cancelled'
      ? 'killed'
      : raw === 'failed' || raw === 'error'
        ? 'failed'
        : 'completed';
  const summary = str(ev.summary);
  const outputPath = str(ev.output_file);
  return [
    {
      kind: 'background_task',
      id,
      status,
      ...(taskId ? { taskId } : {}),
      ...(outputPath ? { outputPath } : {}),
      ...(summary ? { summary } : {}),
    },
  ];
}

/**
 * "Command running in background with ID: X. Output is being written to: P." (Claude Code 2.x tool results); a Monitor
 * answers "Monitor started (task X, expires in 30m unless the source ends first; …)" (VM-387, Claude Code 2.1.333).
 */
const BACKGROUND_ID = /running in (?:the )?background with ID:\s*([\w-]+)|^\s*Monitor started \(task ([\w-]+)/i;
/**
 * A foreground command that outlived its timeout: "Command did not complete within its 120s timeout and was moved to
 * the background (ID: X). Output is being written to: P." (task VM-966: such a job used to go untracked).
 */
const MOVED_ID = /moved to (?:the )?background \(ID:\s*([\w-]+)\)/i;
/** Foreground Bash calls the adapter remembers for {@link MOVED_ID} answers (task VM-966). */
const SHELL_CALLS_KEPT = 500;
const BACKGROUND_OUTPUT = /Output is being written to:\s*(\S+?)\.?(?:\s|$)/i;

/**
 * Tool results that say a call went to the background: its task id and output file (task VM-240). A foreground Bash
 * call moved there after its timeout starts its job here, with the command `shellCalls` kept (task VM-966).
 */
function backgroundResults(
  ev: Json,
  shellCalls?: Map<string, { command?: string; description?: string }>,
): AgentEvent[] {
  const content = obj(ev.message)?.content;
  if (!Array.isArray(content)) return [];
  const out: AgentEvent[] = [];
  for (const raw of content) {
    const c = obj(raw);
    if (c?.type !== 'tool_result' || typeof c.tool_use_id !== 'string') continue;
    const text = typeof c.content === 'string' ? c.content : textOf(c.content);
    const hit = BACKGROUND_ID.exec(text);
    const moved = hit ? null : MOVED_ID.exec(text);
    const id = hit?.[1] ?? hit?.[2] ?? moved?.[1];
    if (!id) continue;
    const path = BACKGROUND_OUTPUT.exec(text)?.[1];
    const call = moved ? shellCalls?.get(c.tool_use_id) : undefined;
    if (moved) shellCalls?.delete(c.tool_use_id);
    out.push({
      kind: 'background_task',
      id: c.tool_use_id,
      status: 'running',
      taskId: id,
      ...(moved ? { tool: 'Bash' } : {}),
      ...(call?.description ? { description: call.description } : {}),
      ...(call?.command ? { command: call.command } : {}),
      ...(path ? { outputPath: path } : {}),
    });
  }
  return out;
}

function textOf(v: unknown): string {
  if (!Array.isArray(v)) return '';
  return v
    .map(obj)
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => c!.text as string)
    .join('\n');
}

const NOTIFICATION = /<task-notification>([\s\S]*?)<\/task-notification>/g;
const TAG = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`);
const XML_ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
const unescapeXml = (s: string) => s.replace(/&(?:amp|lt|gt|quot|#39);/g, (m) => XML_ENTITIES[m] ?? m);

/**
 * Completion notifications of background tasks (task VM-240): Claude Code delivers `<task-notification>` blocks
 * (`task-id`, `tool-use-id`, `status`, `summary` ending in `(exit code N)`, `output-file`) to the session as a queued
 * message; whatever message carries them (user, system, queued command), every string of the line is searched. Never
 * the agent's own text (assistant messages are not passed here).
 *
 * A Monitor (VM-387, recorded with Claude Code 2.1.333) also sends one notification per event: `task-id`, `summary`
 * `Monitor event: "<description>"` and `<event>` with the output lines, no `tool-use-id`, no `status` — progress, the
 * task still runs. Its end is a normal completion (`status completed`, summary `Monitor "…" stream ended`), its expiry
 * an event whose text is `[Monitor expired after 4s with 1 event delivered. …]` — completed too.
 */
function taskNotifications(ev: Json): AgentEvent[] {
  const strings: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (depth > 8) return;
    if (typeof v === 'string') {
      if (v.includes('<task-notification>')) strings.push(v);
    } else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
    else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(ev, 0);
  const out: AgentEvent[] = [];
  const seen = new Set<string>();
  for (const s of strings) {
    for (const m of s.matchAll(NOTIFICATION)) {
      const body = m[1] ?? '';
      const get = (tag: string) => {
        const v = TAG(tag).exec(body)?.[1]?.trim();
        return v ? unescapeXml(v) : undefined;
      };
      const taskId = get('task-id');
      const id = get('tool-use-id') ?? taskId;
      const event = get('event');
      // A Monitor event is progress, unless it is the expiry notice (VM-387).
      const progress = event !== undefined && get('status') === undefined && !/^\[Monitor expired\b/i.test(event);
      const key = `${id}:${progress ? 'progress' : 'end'}`;
      if (!id || seen.has(key)) continue;
      seen.add(key);
      const summary = event !== undefined && !progress ? event : get('summary');
      if (progress) {
        out.push({
          kind: 'background_task',
          id,
          status: 'running',
          ...(taskId ? { taskId } : {}),
          ...(summary ? { summary: summary.slice(0, 2000) } : {}),
        });
        continue;
      }
      const code = summary ? /exit code (-?\d+)/i.exec(summary)?.[1] : undefined;
      const exitCode = code !== undefined ? Number(code) : undefined;
      const raw = (get('status') ?? 'completed').toLowerCase();
      const status: BackgroundTaskStatus =
        raw === 'killed' || raw === 'stopped' || raw === 'cancelled'
          ? 'killed'
          : raw === 'failed' || raw === 'error' || (exitCode !== undefined && exitCode !== 0)
            ? 'failed'
            : 'completed';
      const outputPath = get('output-file');
      out.push({
        kind: 'background_task',
        id,
        status,
        ...(taskId ? { taskId } : {}),
        ...(outputPath ? { outputPath } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(summary ? { summary: summary.slice(0, 2000) } : {}),
      });
    }
  }
  return out;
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
const INTERRUPTED_RE = /\[ede_diagnostic\][^\n]*\bstop_reason=tool_use\b/;

function errorEvent(message: string, auth = false): AgentEvent {
  if (auth || isAuthFailure(message)) return { kind: 'error', message, reason: 'auth' };
  // `--resume <id>` of a conversation the CLI no longer has (task VM-252; Claude Code 2.1.333: an error result with
  // `errors: ["No conversation found with session ID: <id>"]`, also on stderr).
  if (/No conversation found with session ID/i.test(message))
    return { kind: 'error', message, reason: 'resume_not_found' };
  // A turn that ended mid tool use (VM-1774; Claude Code 2.1.33x: an `error_during_execution` result with `errors:
  // ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"]`): the CLI was ended (a signal)
  // while a tool ran or right after its result, before the model answered it. The session can be resumed.
  if (INTERRUPTED_RE.test(message)) return { kind: 'error', message, reason: 'interrupted' };
  return { kind: 'error', message };
}
