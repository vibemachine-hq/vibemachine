/**
 * Record & replay of the provider test kit (SPEC §17.31, task 217): converts a recorded real session — Claude
 * `--output-format stream-json` lines or Codex `exec --json` lines, the format of `test/fixtures/*` — into a scenario
 * of the mock DSL, and normalises transcripts so a replay through the mock CLI can be compared with the recording.
 *
 * What the recorder can see is what it records: assistant text and thinking, tool calls with their commands and
 * arguments (shell, write, edit, read, MCP, sub-agents), failures (limit, credits, auth, API errors), per-turn usage
 * and the session id. Tool effects that the transcript shows are turned into `files:` the replay starts with (a file
 * the session read, `cat` of a file, the old text of a successful edit, a Codex `update` of an existing file), so a
 * replay in an empty directory sees the same workspace. Events the DSL cannot express (other tools, todo lists,
 * transient errors) are replayed verbatim as `raw` lines.
 */
import YAML from 'yaml';

/**
 * @typedef {'claude' | 'codex'} Provider
 * @typedef {Record<string, unknown>} Json
 * @typedef {{ cwd?: string, name?: string }} RecordOptions
 */

/**
 * Scenario (DSL form, ready for YAML) of a recorded transcript.
 * @param {Provider} provider
 * @param {string | readonly string[]} transcript JSON lines (a string is split at newlines)
 * @param {RecordOptions} [opts] `cwd`: the session's working directory (Claude: default from `system/init`; Codex:
 *   default `/workspace`, the run container's); paths below it become relative, tool calls outside it are kept raw.
 * @returns {Json}
 */
export function recordScenario(provider, transcript, opts = {}) {
  const lines = toLines(transcript);
  if (provider === 'claude') return recordClaude(lines, opts);
  if (provider === 'codex') return recordCodex(lines, opts);
  throw new Error(`record: unknown provider ${provider} (claude, codex)`);
}

/** The scenario as YAML (with a header naming its source). */
export function scenarioYaml(scenario, source) {
  const head = `# Recorded ${source ? `from ${source} ` : ''}by vibem-mock record (SPEC §17.31, task 217).\n`;
  return head + YAML.stringify(scenario, { lineWidth: 0 });
}

/** @param {string | readonly string[]} t */
function toLines(t) {
  return (typeof t === 'string' ? t.split('\n') : [...t]).filter((l) => l.trim().length > 0);
}

/** @returns {{ line: string, ev: Json | null }[]} */
function parseLines(lines) {
  return lines.map((line) => {
    try {
      const ev = JSON.parse(line);
      return { line, ev: isObj(ev) ? ev : null };
    } catch {
      return { line, ev: null };
    }
  });
}

/** Relative path below `cwd`, the path itself when relative, null for an absolute path outside it. */
function relPath(cwd, p) {
  if (typeof p !== 'string' || !p) return null;
  if (!p.startsWith('/')) return p;
  const base = cwd ? cwd.replace(/\/+$/, '') : '';
  if (base && p.startsWith(`${base}/`)) return p.slice(base.length + 1);
  return null;
}

class Recorder {
  constructor(cwd) {
    this.cwd = cwd;
    /** @type {Record<string, string>} */
    this.files = {};
    this.written = new Set();
    /** @type {Json[]} */
    this.turns = [];
  }

  /** A file the transcript showed (read, cat, edited) becomes part of the starting workspace, unless the session made it. */
  sawFile(path, content) {
    if (path === null || this.written.has(path) || path in this.files) return;
    this.files[path] = content;
  }

  wrote(path) {
    this.written.add(path);
  }

  doc(name, model, sessionId) {
    return {
      name,
      ...(model ? { model } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(Object.keys(this.files).length ? { files: this.files } : {}),
      turns: this.turns,
    };
  }
}

// ── Claude ─────────────────────────────────────────────────────────────────────────────────────────────────────────

function recordClaude(lines, opts) {
  const events = parseLines(lines);
  const init = events.find((e) => e.ev?.type === 'system' && e.ev.subtype === 'init')?.ev;
  const cwd = opts.cwd ?? (typeof init?.cwd === 'string' ? init.cwd : undefined);
  const rec = new Recorder(cwd);
  const sessionId =
    str(init?.session_id) || str(events.find((e) => typeof e.ev?.session_id === 'string')?.ev?.session_id);
  /** @type {Json[]} */
  let steps = [];
  let lastText = '';
  let terminal = false;
  /** @type {Json | null} */
  let rateLimit = null;
  /** tool_use id → what its tool_result completes */
  const pending = new Map();
  /** tool_use ids replayed raw (their tool_result is raw as well) */
  const rawTools = new Set();
  /** Task tool_use id → the subagent step whose nested steps collect its messages */
  const subagents = new Map();

  const into = (parent) => (parent && subagents.has(parent) ? subagents.get(parent).steps : steps);

  for (const { line, ev } of events) {
    if (!ev) {
      steps.push({ raw: line });
      continue;
    }
    switch (ev.type) {
      case 'system':
        break;
      case 'rate_limit_event': {
        const info = obj(ev.rate_limit_info);
        if (info?.status === 'rejected') rateLimit = info;
        break;
      }
      case 'assistant': {
        if (terminal) break;
        const message = obj(ev.message) ?? {};
        const content = Array.isArray(message.content) ? message.content.map(obj).filter(Boolean) : [];
        const parent = str(ev.parent_tool_use_id) || null;
        if (typeof ev.error === 'string') {
          const text = content
            .filter((c) => c.type === 'text')
            .map((c) => str(c.text))
            .join('\n');
          steps.push(claudeFailure(ev.error, text, rateLimit));
          terminal = true;
          break;
        }
        const target = into(parent);
        // A message with a tool the DSL cannot express is replayed as it is (with its tool result).
        const unsupported = content.some((c) => c.type === 'tool_use' && claudeTool(rec, c) === null);
        if (unsupported) {
          for (const c of content) if (c.type === 'tool_use') rawTools.add(str(c.id));
          target.push({ raw: line });
          break;
        }
        for (const c of content) {
          if (c.type === 'text') {
            target.push({ text: str(c.text) });
            if (!parent) lastText = str(c.text);
          } else if (c.type === 'thinking') {
            target.push({ thinking: str(c.thinking) });
          } else if (c.type === 'tool_use') {
            const mapped = /** @type {{ step: Json, kind: string, path?: string | null }} */ (claudeTool(rec, c));
            target.push(mapped.step);
            pending.set(str(c.id), mapped);
            if (mapped.kind === 'subagent') subagents.set(str(c.id), mapped.step.subagent);
          }
        }
        break;
      }
      case 'user': {
        if (terminal) break;
        const content = Array.isArray(obj(ev.message)?.content) ? obj(ev.message).content.map(obj).filter(Boolean) : [];
        const results = content.filter((c) => c.type === 'tool_result');
        if (results.some((c) => rawTools.has(str(c.tool_use_id)))) {
          into(str(ev.parent_tool_use_id) || null).push({ raw: line });
          break;
        }
        for (const c of results) {
          const p = pending.get(str(c.tool_use_id));
          if (!p) continue;
          pending.delete(str(c.tool_use_id));
          claudeToolResult(rec, p, c, obj(ev.tool_use_result));
        }
        break;
      }
      case 'result': {
        /** @type {Json} */
        const turn = { steps };
        if (!terminal) {
          const usage = claudeUsage(ev);
          if (usage) turn.usage = usage;
          const summary = str(ev.result);
          if (ev.is_error === true) {
            // An error result without the CLI's synthetic error message.
            steps.push({ error: summary.replace(/^API Error: 500 /, '') || 'error' });
          } else if (typeof ev.result === 'string' && summary !== lastText) {
            turn.result = summary;
          }
        }
        rec.turns.push(turn);
        steps = [];
        lastText = '';
        terminal = false;
        rateLimit = null;
        break;
      }
      default:
        if (!terminal) steps.push({ raw: line });
    }
  }
  if (steps.length > 0) {
    // The recording ends without a result: the CLI died (or the recording was cut).
    if (!terminal) steps.push({ crash: { exit: 1, stderr: 'recorded session ended without a result' } });
    rec.turns.push({ steps });
  }
  return rec.doc(opts.name ?? 'recorded-claude', str(init?.model), sessionId);
}

/** DSL step of a Claude tool call, or null when the DSL has none for it (replayed raw). */
function claudeTool(rec, c) {
  const input = obj(c.input) ?? {};
  const name = str(c.name);
  switch (name) {
    case 'Bash': {
      const command = str(input.command);
      if (!command) return null;
      return {
        kind: 'shell',
        step: { shell: typeof input.description === 'string' ? { command, description: input.description } : command },
        command,
      };
    }
    case 'Write': {
      const path = relPath(rec.cwd, input.file_path);
      if (path === null || typeof input.content !== 'string') return null;
      rec.wrote(path);
      return { kind: 'write', step: { write: { path, content: input.content } }, path };
    }
    case 'Edit': {
      const path = relPath(rec.cwd, input.file_path);
      if (path === null || typeof input.old_string !== 'string') return null;
      return {
        kind: 'edit',
        step: {
          edit: {
            path,
            old: input.old_string,
            new: str(input.new_string),
            ...(input.replace_all === true ? { all: true } : {}),
          },
        },
        path,
        old: input.old_string,
      };
    }
    case 'Read': {
      const path = relPath(rec.cwd, input.file_path);
      if (path === null) return null;
      return { kind: 'read', step: { read: path }, path };
    }
    case 'Task': {
      return {
        kind: 'subagent',
        step: {
          subagent: {
            description: str(input.description) || 'Subagent task',
            prompt: str(input.prompt),
            agent: str(input.subagent_type) || 'general-purpose',
            steps: [],
          },
        },
      };
    }
    default: {
      const m = /^mcp__([^_](?:[^_]|_(?!_))*)__(.+)$/.exec(name);
      if (!m) return null;
      return { kind: 'mcp', step: { mcp: { server: m[1], tool: m[2], args: input, result: 'ok' } } };
    }
  }
}

function claudeToolResult(rec, p, c, toolUseResult) {
  const isError = c.is_error === true;
  const text = textOf(c.content);
  switch (p.kind) {
    case 'read': {
      if (isError) return;
      const file = obj(toolUseResult?.file);
      const content =
        typeof file?.content === 'string'
          ? file.content
          : text
              .split('\n')
              .map((l) => l.replace(/^\s*\d+\t/, ''))
              .join('\n');
      rec.sawFile(p.path, content);
      return;
    }
    case 'edit':
      if (!isError) rec.sawFile(p.path, p.old);
      return;
    case 'shell': {
      const path = catPath(p.command);
      if (path && !isError) rec.sawFile(relPath(rec.cwd, path), text);
      return;
    }
    case 'mcp':
      p.step.mcp.result = text;
      return;
    case 'subagent':
      p.step.subagent.result = text;
      if (p.step.subagent.steps.length === 0) p.step.subagent.steps.push({ text });
      return;
  }
}

/** Terminal DSL step of a Claude API error message (`assistant` with `error`). */
function claudeFailure(error, text, rateLimit) {
  switch (error) {
    case 'rate_limit':
      return {
        limit: {
          window: str(rateLimit?.rateLimitType) || 'five_hour',
          ...(typeof rateLimit?.resetsAt === 'number' ? { resets_at: rateLimit.resetsAt } : {}),
          message: text,
        },
      };
    case 'billing_error':
      return { credits: { message: text } };
    case 'authentication_failed':
      return { auth: { variant: /expired|refresh/i.test(text) ? 'refresh_used' : 'invalid', message: text } };
    default:
      return { error: text.replace(/^API Error: 500 /, '') || error };
  }
}

/** Per-turn usage of the main model (most output) of a Claude result. */
function claudeUsage(ev) {
  const per = obj(ev.model_usage_since_last_result) ?? obj(ev.modelUsage);
  if (!per) return null;
  const entries = Object.entries(per)
    .filter(([m]) => m !== '<synthetic>')
    .map(([, u]) => obj(u) ?? {});
  if (entries.length === 0) return null;
  const u = entries.reduce((a, b) => (num(b.outputTokens) > num(a.outputTokens) ? b : a));
  return {
    input: num(u.inputTokens),
    output: num(u.outputTokens),
    cache_read: num(u.cacheReadInputTokens),
    cache_write: num(u.cacheCreationInputTokens),
    ...(num(u.thinkingTokens) > 0 ? { reasoning: num(u.thinkingTokens) } : {}),
    ...(typeof u.costUSD === 'number' ? { cost_usd: u.costUSD } : {}),
  };
}

// ── Codex ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function recordCodex(lines, opts) {
  const cwd = opts.cwd ?? '/workspace';
  const rec = new Recorder(cwd);
  const events = parseLines(lines);
  let sessionId = '';
  /** @type {Json[]} */
  let steps = [];
  let open = false;
  /** item ids replayed raw (all their item events) */
  const rawItems = new Set();

  const finish = (/** @type {Json} */ extra = {}) => {
    rec.turns.push({ steps, ...extra });
    steps = [];
    open = false;
  };
  let thread = '';
  /** @type {Json} */
  let total = {};

  for (const { line, ev } of events) {
    if (!ev) {
      steps.push({ raw: line });
      continue;
    }
    switch (ev.type) {
      case 'thread.started':
        if (!sessionId) sessionId = str(ev.thread_id);
        if (str(ev.thread_id) !== thread) total = {};
        thread = str(ev.thread_id);
        break;
      case 'turn.started':
        if (open && steps.length) finish();
        open = true;
        break;
      case 'item.started':
      case 'item.updated':
      case 'item.completed': {
        const item = obj(ev.item);
        if (!item) {
          steps.push({ raw: line });
          break;
        }
        const id = str(item.id);
        if (rawItems.has(id)) {
          steps.push({ raw: line });
          break;
        }
        const mapped = ev.type === 'item.completed' ? codexItem(rec, item) : codexMapped(rec, item);
        if (mapped === null) {
          rawItems.add(id);
          steps.push({ raw: line });
        } else if (mapped !== undefined) {
          steps.push(...mapped);
        }
        break;
      }
      case 'error':
        steps.push({ raw: line });
        break;
      case 'turn.failed': {
        const message = str(obj(ev.error)?.message) || 'turn failed';
        // The CLI prints the final error twice (`error`, then `turn.failed`); the DSL's failure steps emit both.
        const last = steps.at(-1);
        if (typeof last?.raw === 'string' && rawErrorMessage(last.raw) === message) steps.pop();
        steps.push(codexFailure(message));
        finish();
        break;
      }
      case 'turn.completed': {
        // The CLI reports the thread's running total (VM-2252); a scenario turn has its own usage.
        const now = obj(ev.usage) ?? {};
        const before = total;
        const u = Object.fromEntries(Object.entries(now).map(([k, v]) => [k, Math.max(0, num(v) - num(before[k]))]));
        total = now;
        const cached = num(u.cached_input_tokens);
        const written = num(u.cache_write_input_tokens);
        finish({
          usage: {
            input: Math.max(0, num(u.input_tokens) - cached - written),
            output: num(u.output_tokens),
            cache_read: cached,
            ...(written > 0 ? { cache_write: written } : {}),
            reasoning: num(u.reasoning_output_tokens),
          },
        });
        break;
      }
      default:
        steps.push({ raw: line });
    }
  }
  if (steps.length > 0) {
    steps.push({ crash: { exit: 1, stderr: 'recorded session ended without turn.completed' } });
    finish();
  }
  return rec.doc(opts.name ?? 'recorded-codex', '', sessionId);
}

/**
 * `item.started` / `item.updated` of a mapped item type: nothing (the mock emits its own); null for item types the DSL
 * cannot express (replayed raw).
 */
function codexMapped(rec, item) {
  switch (item.type) {
    case 'command_execution':
      return undefined;
    case 'mcp_tool_call':
      return undefined;
    case 'agent_message':
    case 'reasoning':
      return undefined;
    case 'file_change':
      return codexFileChange(rec, item, false) === null ? null : undefined;
    default:
      return null;
  }
}

/** DSL steps of a completed Codex item; null = replay raw. */
function codexItem(rec, item) {
  switch (item.type) {
    case 'agent_message':
      return [{ text: str(item.text) }];
    case 'reasoning':
      return [{ thinking: str(item.text) }];
    case 'command_execution': {
      const command = unwrapShell(str(item.command));
      if (!command) return null;
      const path = catPath(command);
      if (path && item.exit_code === 0) rec.sawFile(relPath(rec.cwd, path), str(item.aggregated_output));
      return [{ shell: command }];
    }
    case 'mcp_tool_call': {
      if (item.status === 'failed') return null;
      const result = textOf(obj(item.result)?.content);
      return [
        {
          mcp: {
            server: str(item.server),
            tool: str(item.tool),
            args: obj(item.arguments) ?? {},
            result: result || 'ok',
          },
        },
      ];
    }
    case 'file_change':
      return codexFileChange(rec, item, true);
    default:
      return null;
  }
}

/** One added/updated file per item (what the mock emits); others are replayed raw. */
function codexFileChange(rec, item, apply) {
  const changes = Array.isArray(item.changes) ? item.changes.map(obj).filter(Boolean) : [];
  if (changes.length !== 1 || item.status !== 'completed') return null;
  const change = /** @type {Json} */ (changes[0]);
  const path = relPath(rec.cwd, change.path);
  if (path === null || (change.kind !== 'add' && change.kind !== 'update')) return null;
  if (!apply) return undefined;
  // Codex shows no content: an update needs the file to exist, an add needs it to be missing.
  if (change.kind === 'update') rec.sawFile(path, '');
  rec.wrote(path);
  return [{ write: { path, content: '' } }];
}

function codexFailure(message) {
  if (/usage limit|rate limit/i.test(message)) return { limit: { message } };
  if (/exceeded your current quota|credit balance/i.test(message)) return { credits: { message } };
  return { error: message };
}

function rawErrorMessage(line) {
  try {
    const ev = JSON.parse(line);
    return ev?.type === 'error' ? ev.message : undefined;
  } catch {
    return undefined;
  }
}

/** `bash -lc 'cmd'` (any shell path) → `cmd`; other commands as they are. */
export function unwrapShell(command) {
  const m = /^(?:\S*\/)?(?:bash|sh|zsh) -lc '((?:[^']|'\\'')*)'$/s.exec(command);
  return m ? /** @type {string} */ (m[1]).replace(/'\\''/g, "'") : command;
}

/** The file of a plain `cat <file>` command, else null. */
function catPath(command) {
  const m = /^cat (?:'([^']+)'|"([^"]+)"|([^\s'"|;&<>$`]+))$/.exec(command.trim());
  return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
}

// ── Normalised transcripts ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * The provider-independent essence of a transcript for comparing a replay with its recording: event order, texts,
 * tool calls with their inputs and results, failures and token usage. Dropped: ids (session, message, tool, item),
 * uuids, timestamps, durations, costs, informational events (`system` other than `init`, rate limit events that are
 * not rejections, Codex `item.updated`); paths below `cwd` become `<cwd>/…`, the shell of Codex commands `bash`.
 * @param {Provider} provider
 * @param {string | readonly string[]} transcript
 * @param {{ cwd?: string | readonly string[] }} [opts] working directories to replace (Claude: also the `init` cwd)
 * @returns {Json[]}
 */
export function normaliseTranscript(provider, transcript, opts = {}) {
  const events = parseLines(toLines(transcript));
  const cwds = new Set(typeof opts.cwd === 'string' ? [opts.cwd] : (opts.cwd ?? []));
  for (const { ev } of events) {
    if (ev?.type === 'system' && ev.subtype === 'init' && typeof ev.cwd === 'string') cwds.add(ev.cwd);
  }
  const paths = [...cwds].filter(Boolean).sort((a, b) => b.length - a.length);
  const norm = (v) => deepMap(v, (s) => paths.reduce((acc, p) => acc.split(p).join('<cwd>'), s));
  const out = [];
  for (const { line, ev } of events) {
    if (!ev) {
      out.push({ type: '<malformed>', line: line.length > 200 ? `${line.slice(0, 200)}…` : line });
      continue;
    }
    const n = provider === 'claude' ? normClaude(ev) : normCodex(ev);
    if (n) out.push(norm(n));
  }
  return out;
}

function normClaude(ev) {
  switch (ev.type) {
    case 'system':
      return ev.subtype === 'init' ? { type: 'system/init', model: ev.model ?? null } : null;
    case 'rate_limit_event': {
      const info = obj(ev.rate_limit_info);
      return info?.status === 'rejected'
        ? { type: 'rate_limit_event', status: 'rejected', window: info.rateLimitType ?? null }
        : null;
    }
    case 'assistant': {
      const content = Array.isArray(obj(ev.message)?.content) ? obj(ev.message).content.map(obj).filter(Boolean) : [];
      return {
        type: 'assistant',
        ...(ev.parent_tool_use_id ? { sub: true } : {}),
        ...(typeof ev.error === 'string' ? { error: ev.error } : {}),
        content: content.map((c) => {
          if (c.type === 'text') return { text: c.text };
          if (c.type === 'thinking') return { thinking: c.thinking };
          if (c.type === 'tool_use') {
            const input = { ...(obj(c.input) ?? {}) };
            if (input.replace_all === false) delete input.replace_all; // the CLI's default, spelled out or not
            return { tool: c.name, input };
          }
          return { type: c.type };
        }),
      };
    }
    case 'user': {
      const content = Array.isArray(obj(ev.message)?.content) ? obj(ev.message).content.map(obj).filter(Boolean) : [];
      const results = content.filter((c) => c.type === 'tool_result');
      if (results.length === 0) return null;
      return {
        type: 'tool_result',
        ...(ev.parent_tool_use_id ? { sub: true } : {}),
        results: results.map((c) => ({ content: textOf(c.content), is_error: c.is_error === true })),
      };
    }
    case 'result': {
      const usage = claudeUsage(ev);
      return {
        type: 'result',
        is_error: ev.is_error === true,
        result: ev.result ?? null,
        api_error_status: ev.api_error_status ?? null,
        usage: usage
          ? { input: usage.input, output: usage.output, cache_read: usage.cache_read, cache_write: usage.cache_write }
          : null,
      };
    }
    default:
      return { type: ev.type ?? null };
  }
}

function normCodex(ev) {
  switch (ev.type) {
    case 'thread.started':
    case 'turn.started':
      return { type: ev.type };
    case 'item.updated':
      return null;
    case 'item.started':
    case 'item.completed': {
      const { id: _id, result: _result, ...item } = obj(ev.item) ?? {};
      if (typeof item.command === 'string') item.command = item.command.replace(/^\S*\/(bash|sh|zsh) -lc /, '$1 -lc ');
      return { type: ev.type, item };
    }
    case 'turn.completed': {
      const u = obj(ev.usage) ?? {};
      return {
        type: ev.type,
        usage: {
          input_tokens: num(u.input_tokens),
          cached_input_tokens: num(u.cached_input_tokens),
          cache_write_input_tokens: num(u.cache_write_input_tokens),
          output_tokens: num(u.output_tokens),
          reasoning_output_tokens: num(u.reasoning_output_tokens),
        },
      };
    }
    case 'turn.failed':
      return { type: ev.type, message: obj(ev.error)?.message ?? null };
    case 'error':
      return { type: ev.type, message: ev.message ?? null };
    default:
      return { type: ev.type ?? null };
  }
}

// ── helpers ────────────────────────────────────────────────────────────────────────────────────────────────────────

function deepMap(v, f) {
  if (typeof v === 'string') return f(v);
  if (Array.isArray(v)) return v.map((x) => deepMap(x, f));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepMap(x, f)]));
  return v;
}

/** Text of a tool result: a string, or the text blocks of a content list. */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(obj)
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => /** @type {string} */ (c?.text))
    .join('\n');
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** @returns {Json | null} */
function obj(v) {
  return isObj(v) ? v : null;
}

function str(v) {
  return typeof v === 'string' ? v : '';
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}
