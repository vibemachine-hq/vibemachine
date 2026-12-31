/**
 * Mock `claude` (Claude Code) for the provider test kit (SPEC §17.31, task 216). Flag-compatible with the options the
 * adapter uses (`claude -p --input-format stream-json --output-format stream-json --verbose --model … --effort …
 * --permission-mode … [--mcp-config …] --strict-mcp-config [--resume <id>]`), emitting stream-json lines in the shapes
 * of the recorded fixtures (test/fixtures/claude). Each user message on stdin plays one scenario turn.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  delayMs,
  editFile,
  filler,
  hangForever,
  readFile,
  runShell,
  sleep,
  tokens,
  writeFile,
  writeLine,
} from './actions.mjs';
import {
  MockSession,
  UnknownSessionError,
  logInvocation,
  mcpSummary,
  one,
  parseArgs,
  readAllStdin,
  stdinLines,
} from './session.mjs';

export const CLAUDE_MOCK_VERSION = 'mock (Claude Code)';

const VALUES = [
  '--input-format',
  '--output-format',
  '--model',
  '--effort',
  '--permission-mode',
  '--mcp-config',
  '--resume',
  '--session-id',
  '--system-prompt',
  '--append-system-prompt',
  '--allowedTools',
  '--disallowedTools',
  '--max-turns',
  '--fallback-model',
  '--settings',
  '--setting-sources',
  '--add-dir',
  '--plugin-dir',
  '--agents',
  '--max-budget-usd',
  '--json-schema',
];
const FLAGS = [
  '--print',
  '--verbose',
  '--strict-mcp-config',
  '--dangerously-skip-permissions',
  '--include-partial-messages',
  '--replay-user-messages',
  '--continue',
  '--debug',
  '--version',
  '--help',
];
const ALIASES = {
  '-p': '--print',
  '-r': '--resume',
  '-c': '--continue',
  '-d': '--debug',
  '-v': '--version',
  '-h': '--help',
  '--allowed-tools': '--allowedTools',
  '--disallowed-tools': '--disallowedTools',
};
const MODEL_ALIASES = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5' };
const TOOLS = ['Task', 'Bash', 'Edit', 'Read', 'Write', 'WebFetch', 'WebSearch'];

/** @param {string[]} argv arguments after the binary */
export async function runClaude(argv) {
  if (argv[0] === 'setup-token') return setupToken();
  const parsed = parseArgs(argv, { values: VALUES, flags: FLAGS, aliases: ALIASES });
  if (parsed.error) return fail(`error: unknown option '${parsed.error}'`);
  const { opts, positional } = parsed;
  if (opts['--version']) {
    await writeLine(CLAUDE_MOCK_VERSION);
    return 0;
  }
  if (opts['--help']) {
    await writeLine('Usage: claude [options] [prompt]  (VibeMachine mock: only -p/--print is supported)');
    return 0;
  }
  if (!opts['--print']) return fail('mock claude: interactive mode is not supported, use -p');
  const inputFormat = one(opts['--input-format']) ?? 'text';
  const outputFormat = one(opts['--output-format']) ?? 'text';
  if (!['text', 'stream-json'].includes(inputFormat)) return fail(`Error: Invalid input format "${inputFormat}"`);
  if (!['text', 'json', 'stream-json'].includes(outputFormat)) {
    return fail(`Error: Invalid output format "${outputFormat}"`);
  }
  if (outputFormat === 'stream-json' && !opts['--verbose']) {
    return fail('Error: When using --print, --output-format=stream-json requires --verbose');
  }
  if (inputFormat === 'stream-json' && outputFormat !== 'stream-json') {
    return fail('Error: --input-format=stream-json requires output-format=stream-json.');
  }
  const effort = one(opts['--effort']);
  if (effort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
    return fail(`error: option '--effort <level>' argument '${effort}' is invalid.`);
  }

  let mcp;
  try {
    mcp = claudeMcp(one(opts['--mcp-config']));
  } catch (err) {
    return fail(`Error: Invalid MCP configuration: ${err instanceof Error ? err.message : String(err)}`);
  }
  const resumeId = one(opts['--resume']);
  let session;
  try {
    session = new MockSession('claude', {
      mcp,
      ...(resumeId ? { resumeId } : {}),
      ...(one(opts['--session-id']) ? { sessionId: one(opts['--session-id']) } : {}),
      newId: randomUUID,
      baseDir: process.cwd(),
    });
  } catch (err) {
    if (err instanceof UnknownSessionError) return fail(`No conversation found with session ID: ${err.sessionId}`);
    return fail(err instanceof Error ? err.message : String(err));
  }
  const flagModel = one(opts['--model']);
  const model = session.scenario.model ?? (flagModel ? (MODEL_ALIASES[flagModel] ?? flagModel) : 'claude-sonnet-5-5');
  const out = new ClaudeStream(session, model, outputFormat);
  logInvocation({
    provider: 'claude',
    argv,
    cwd: process.cwd(),
    session: session.id,
    scenario: session.state.scenario,
    mcp,
  });

  if (inputFormat === 'stream-json') {
    let any = false;
    for await (const line of stdinLines()) {
      const prompt = userPrompt(line);
      if (prompt === null) continue;
      any = true;
      logInvocation({ provider: 'claude', session: session.id, prompt });
      if (opts['--replay-user-messages'])
        await out.emit({ ...JSON.parse(line), session_id: session.id, isReplay: true });
      const code = await out.turn(prompt);
      if (code !== 0) return code;
    }
    if (!any)
      return fail('Error: Input must be provided either through stdin or as a prompt argument when using --print');
    return 0;
  }
  const prompt = positional.length > 0 ? positional.join(' ') : (await readAllStdin()).trim();
  if (!prompt)
    return fail('Error: Input must be provided either through stdin or as a prompt argument when using --print');
  logInvocation({ provider: 'claude', session: session.id, prompt });
  return out.turn(prompt);
}

/** The text of a stream-json `user` message, or null for other lines (control messages, junk). */
function userPrompt(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return null;
  }
  if (msg?.type !== 'user') return null;
  const content = msg.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    // Image blocks (task 537) show in the prompt as `[image: <media type>, <n> bytes]`, so scenarios can match or
    // record them (`{{prompt}}`); a malformed one is refused like the API does.
    const parts = [];
    for (const c of content) {
      if (c?.type === 'text' && typeof c.text === 'string') parts.push(c.text);
      else if (c?.type === 'image') {
        const src = c.source;
        if (
          src?.type !== 'base64' ||
          typeof src.data !== 'string' ||
          !/^image\/(png|jpeg|gif|webp)$/.test(src.media_type)
        )
          parts.push('[invalid image block]');
        else parts.push(`[image: ${src.media_type}, ${Buffer.from(src.data, 'base64').length} bytes]`);
      }
    }
    return parts.join('\n');
  }
  return null;
}

async function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  return code;
}

class ClaudeStream {
  constructor(session, model, format) {
    this.session = session;
    this.model = model;
    this.format = format;
    this.toolSeq = 0;
  }

  async emit(event) {
    if (this.format === 'stream-json') await writeLine(JSON.stringify(event));
  }

  /** Plays one turn; returns the exit code (0 = keep reading input). */
  async turn(prompt) {
    const cwd = process.cwd();
    // `/compact [instructions]` (task VM-79): Claude Code compacts the session in place — no scenario turn is played.
    if (/^\/compact(\s|$)/.test(prompt.trim())) return this.compact();
    const turn = this.session.take(prompt, cwd);
    // Like Claude Code, which writes its session file as the turn goes: an interrupted session (takeover, task 81)
    // stays resumable.
    this.session.save();
    const started = Date.now();
    /** @type {Record<string, {input: number, output: number, cacheRead: number, cacheWrite: number, requests: number}>} */
    this.turnUsage = {};
    this.lastText = '';
    this.rateLimitShown = false;
    this.promptTokens = tokens(prompt);
    // At the start of every turn, not only of the process (VM-2329).
    await this.emit({
      type: 'system',
      subtype: 'init',
      cwd,
      session_id: this.session.id,
      tools: TOOLS,
      mcp_servers: [],
      model: this.model,
      permissionMode: 'bypassPermissions',
      apiKeySource: 'none',
      claude_code_version: 'mock',
      uuid: randomUUID(),
    });
    for (const step of turn.steps) {
      const code = await this.step(step, null, cwd);
      if (code !== undefined) {
        this.session.save();
        return code;
      }
    }
    return this.finish(turn, started);
  }

  /**
   * A manual compaction as Claude Code reports it over stream-json (task VM-79): status `compacting`, the
   * `compact_boundary` with the context size before it, status `null`, then a plain success result.
   */
  async compact() {
    const started = Date.now();
    this.turnUsage = {};
    this.lastText = '';
    const before = Object.values(this.session.state.usage).reduce(
      (n, u) => n + (u.inputTokens ?? 0) + (u.cacheReadInputTokens ?? 0) + (u.cacheCreationInputTokens ?? 0),
      0,
    );
    const status = (value) =>
      this.emit({ type: 'system', subtype: 'status', status: value, session_id: this.session.id, uuid: randomUUID() });
    await status('compacting');
    await this.emit({
      type: 'system',
      subtype: 'compact_boundary',
      session_id: this.session.id,
      uuid: randomUUID(),
      compact_metadata: { trigger: 'manual', pre_tokens: before },
    });
    await status(null);
    return this.finish({ steps: [], result: '' }, started);
  }

  /** @returns {Promise<number | undefined>} an exit code when the step ends the process */
  async step(step, parent, cwd) {
    switch (step.type) {
      case 'text':
        this.lastText = step.text;
        await this.assistant([{ type: 'text', text: step.text }], parent);
        return;
      case 'thinking':
        await this.assistant([{ type: 'thinking', thinking: step.text, signature: '' }], parent);
        return;
      case 'context':
        // A call that read this much context from the cache (VM-1679).
        await this.assistant(
          [{ type: 'text', text: 'Reading more context.' }],
          parent,
          8,
          Math.max(0, step.tokens - 10),
        );
        return;
      case 'shell': {
        const input = { command: step.command, ...(step.description ? { description: step.description } : {}) };
        const id = await this.toolUse('Bash', input, parent);
        const r = await runShell(step.command, { cwd, ...(step.timeoutMs ? { timeoutMs: step.timeoutMs } : {}) });
        const text = r.isError ? `Exit code ${r.exitCode}\n${r.output}`.trimEnd() : r.output.trimEnd();
        await this.toolResult(id, text, r.isError, parent, { stdout: r.output, stderr: '', interrupted: false });
        return;
      }
      case 'write': {
        const id = await this.toolUse('Write', { file_path: absPath(cwd, step.path), content: step.content }, parent);
        const r = writeFile(cwd, step.path, step.content);
        const text = r.created
          ? `File created successfully at: ${r.path}`
          : `The file ${r.path} has been updated successfully.`;
        await this.toolResult(id, text, false, parent, { type: r.created ? 'create' : 'update', filePath: r.path });
        return;
      }
      case 'edit': {
        const input = {
          file_path: absPath(cwd, step.path),
          old_string: step.old,
          new_string: step.new,
          replace_all: step.all,
        };
        const id = await this.toolUse('Edit', input, parent);
        const r = editFile(cwd, step.path, step.old, step.new, step.all);
        if (r.error) await this.toolResult(id, `<tool_use_error>${r.error}</tool_use_error>`, true, parent);
        else await this.toolResult(id, `The file ${r.path} has been updated successfully.`, false, parent);
        return;
      }
      case 'read': {
        const id = await this.toolUse('Read', { file_path: absPath(cwd, step.path) }, parent);
        const r = readFile(cwd, step.path);
        if (r.error) {
          await this.toolResult(id, `<tool_use_error>${r.error}</tool_use_error>`, true, parent);
        } else {
          const numbered = (r.content ?? '')
            .split('\n')
            .map((l, i) => `${i + 1}\t${l}`)
            .join('\n');
          await this.toolResult(id, numbered, false, parent, {
            type: 'text',
            file: { filePath: r.path, content: r.content },
          });
        }
        return;
      }
      case 'mcp': {
        const id = await this.toolUse(`mcp__${step.server}__${step.tool}`, step.args, parent);
        await this.toolResult(id, [{ type: 'text', text: step.result }], false, parent);
        return;
      }
      case 'subagent': {
        const id = await this.toolUse(
          'Task',
          { description: step.description, prompt: step.prompt, subagent_type: step.agent },
          parent,
        );
        const outer = { model: this.model, lastText: this.lastText };
        if (step.model) this.model = step.model;
        this.lastText = '';
        for (const s of step.steps) await this.step(s, id, cwd);
        const result = step.result ?? this.lastText;
        this.model = outer.model;
        this.lastText = outer.lastText;
        await this.toolResult(id, [{ type: 'text', text: result }], false, parent);
        return;
      }
      case 'delay':
        await sleep(delayMs(step.ms));
        return;
      case 'huge': {
        const body = filler(step.bytes);
        if (step.as === 'text') {
          this.lastText = body;
          await this.assistant([{ type: 'text', text: body }], parent);
        } else {
          const id = await this.toolUse('Bash', { command: `cat huge-output-${step.bytes}.log` }, parent);
          await this.toolResult(id, body, false, parent);
        }
        return;
      }
      case 'raw':
        await writeLine(step.line);
        return;
      case 'limit': {
        const resetsAt = step.resetsAt ?? ceilMinute(Date.now() / 1000 + (step.resetsInMinutes ?? 150) * 60);
        await this.emit({
          type: 'rate_limit_event',
          rate_limit_info: {
            status: 'rejected',
            resetsAt,
            rateLimitType: step.window,
            overageStatus: 'rejected',
            isUsingOverage: false,
          },
          uuid: randomUUID(),
          session_id: this.session.id,
        });
        const label = { five_hour: 'session', seven_day: 'weekly', seven_day_opus: 'Opus' }[step.window] ?? 'usage';
        const text = step.message ?? `You've hit your ${label} limit · resets ${wallClock(resetsAt)}`;
        return this.apiError('rate_limit', text, 429);
      }
      case 'credits':
        return this.apiError('billing_error', step.message ?? 'Credit balance is too low', 400);
      case 'auth': {
        const text =
          step.message ??
          (step.variant === 'refresh_used'
            ? 'OAuth token has expired · Please run /login'
            : 'Invalid API key · Please run /login');
        return this.apiError('authentication_failed', text, 401);
      }
      case 'error':
        return this.apiError('server_error', `API Error: 500 ${step.message}`, 500);
      case 'crash':
        process.stderr.write(`${step.stderr}\n`);
        return step.exit;
      case 'interrupt':
        return this.interrupted(step, parent);
      case 'hang':
        return hangForever();
    }
    return;
  }

  count(output) {
    const u = (this.turnUsage[this.model] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 });
    const first = Object.values(this.turnUsage).every((x) => x.requests === 0);
    u.input += first ? this.promptTokens : 2;
    u.output += output;
    u.requests += 1;
    return u;
  }

  async assistant(content, parent, outputTokens, cacheRead = 0) {
    const out =
      outputTokens ?? content.reduce((n, c) => n + tokens(c.text ?? c.thinking ?? JSON.stringify(c.input ?? '')), 0);
    this.count(out);
    await this.emit({
      type: 'assistant',
      message: {
        model: this.model,
        id: `msg_mock_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
        type: 'message',
        role: 'assistant',
        content,
        stop_reason: null,
        usage: {
          input_tokens: 2,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: cacheRead,
          output_tokens: out,
        },
      },
      parent_tool_use_id: parent,
      session_id: this.session.id,
      uuid: randomUUID(),
    });
    if (!this.rateLimitShown) {
      this.rateLimitShown = true;
      await this.emit({
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'allowed',
          resetsAt: ceilMinute(Date.now() / 1000 + 3 * 3600),
          rateLimitType: 'five_hour',
          isUsingOverage: false,
          // Account-wide windows like the real CLI (task 528); `VIBEM_MOCK_UTILIZATION` sets the 5 h share.
          unifiedWindows: {
            five_hour: {
              utilization: Number(process.env.VIBEM_MOCK_UTILIZATION ?? '0.16'),
              resetsAt: ceilMinute(Date.now() / 1000 + 3 * 3600),
              status: 'allowed',
            },
            seven_day: { utilization: 0.24, resetsAt: ceilMinute(Date.now() / 1000 + 4 * 86400), status: 'allowed' },
          },
        },
        uuid: randomUUID(),
        session_id: this.session.id,
      });
    }
  }

  async toolUse(name, input, parent) {
    const id = `toolu_mock_${String(++this.toolSeq).padStart(4, '0')}_${randomUUID().slice(0, 8)}`;
    await this.assistant([{ type: 'tool_use', id, name, input }], parent);
    return id;
  }

  async toolResult(id, content, isError, parent, toolUseResult) {
    await this.emit({
      type: 'user',
      message: {
        role: 'user',
        content: [{ tool_use_id: id, type: 'tool_result', content, ...(isError ? { is_error: true } : {}) }],
      },
      parent_tool_use_id: parent,
      session_id: this.session.id,
      uuid: randomUUID(),
      ...(toolUseResult ? { tool_use_result: toolUseResult } : {}),
    });
  }

  /** An API error as the CLI renders it: a synthetic assistant message with `error`, then an error result. */
  /**
   * Ended mid tool use (VM-1774): the tool call, no tool result, then the error result Claude Code 2.1.33x writes
   * (verbatim from runs 01M9GB0D/01M9GJN6/01M9BT1W/01M9BT1R); the session stays resumable.
   */
  async interrupted(step, parent) {
    await this.toolUse('Bash', { command: step.command, description: 'Run a command' }, parent);
    await this.emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      duration_ms: 400,
      duration_api_ms: 0,
      num_turns: 1,
      stop_reason: 'tool_use',
      session_id: this.session.id,
      total_cost_usd: 0,
      usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      modelUsage: {},
      permission_denials: [],
      errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use'],
      uuid: randomUUID(),
    });
    return step.exit;
  }

  async apiError(error, text, status) {
    await this.emit({
      type: 'assistant',
      message: {
        model: '<synthetic>',
        id: `msg_synthetic_${randomUUID().slice(0, 8)}`,
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text }],
        stop_reason: 'stop_sequence',
        usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      },
      parent_tool_use_id: null,
      session_id: this.session.id,
      uuid: randomUUID(),
      error,
    });
    const result = {
      type: 'result',
      subtype: 'success',
      is_error: true,
      api_error_status: status,
      duration_ms: 400,
      duration_api_ms: 0,
      num_turns: 1,
      result: text,
      stop_reason: 'stop_sequence',
      session_id: this.session.id,
      total_cost_usd: 0,
      usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      modelUsage: {},
      permission_denials: [],
      terminal_reason: 'completed',
      uuid: randomUUID(),
    };
    await this.emit(result);
    if (this.format === 'json') await writeLine(JSON.stringify(result));
    if (this.format === 'text') await writeLine(text);
    return 1;
  }

  async finish(turn, started) {
    const per = {};
    for (const [model, u] of Object.entries(this.turnUsage)) {
      per[model] = modelUsage(u.input, u.output, u.cacheRead, u.cacheWrite, 0, undefined);
    }
    if (turn.usage) {
      const t = turn.usage;
      per[this.model] = modelUsage(
        t.input ?? 0,
        t.output ?? 0,
        t.cache_read ?? 0,
        t.cache_write ?? 0,
        t.reasoning ?? 0,
        t.cost_usd,
      );
    }
    for (const [model, u] of Object.entries(per)) this.session.addUsage(model, u);
    const requests = Object.values(this.turnUsage).reduce((n, u) => n + u.requests, 0) || 1;
    const main = per[this.model] ?? modelUsage(0, 0, 0, 0, 0, 0);
    const summary = turn.result ?? this.lastText;
    const cumulative = this.session.state.usage;
    const result = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      api_error_status: null,
      duration_ms: Date.now() - started,
      duration_api_ms: Date.now() - started,
      num_turns: requests,
      result: summary,
      stop_reason: 'end_turn',
      session_id: this.session.id,
      total_cost_usd: Object.values(cumulative).reduce((n, u) => n + (u.costUSD ?? 0), 0),
      usage: {
        input_tokens: main.inputTokens,
        cache_creation_input_tokens: main.cacheCreationInputTokens,
        cache_read_input_tokens: main.cacheReadInputTokens,
        output_tokens: main.outputTokens,
      },
      modelUsage: cumulative,
      model_usage_since_last_result: per,
      permission_denials: [],
      terminal_reason: 'completed',
      uuid: randomUUID(),
    };
    await this.emit(result);
    if (this.format === 'json') await writeLine(JSON.stringify(result));
    if (this.format === 'text') await writeLine(summary);
    this.session.save();
    return 0;
  }
}

/** Claude's `modelUsage` entry; cost at haiku-like list prices unless the scenario gives one. */
function modelUsage(input, output, cacheRead, cacheWrite, thinking, cost) {
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: cacheWrite,
    thinkingTokens: thinking,
    webSearchRequests: 0,
    costUSD: cost ?? (input * 1 + output * 5 + cacheRead * 0.1 + cacheWrite * 1.25) / 1e6,
    // As recorded with Claude Code 2.1.332 (task VM-78: the adapter reads the window from here).
    contextWindow: 1000000,
    maxOutputTokens: 128000,
  };
}

function absPath(cwd, p) {
  return p.startsWith('/') ? p : `${cwd.replace(/\/$/, '')}/${p}`;
}

function ceilMinute(epochSeconds) {
  return Math.ceil(epochSeconds / 60) * 60;
}

/** `3:30pm (UTC)` / `3pm (UTC)` like the CLI's limit message. */
function wallClock(epochSeconds) {
  const d = new Date(epochSeconds * 1000);
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}${m ? `:${String(m).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'} (UTC)`;
}

/**
 * `{{mcp}}` of a `--mcp-config` file (task 292): its `mcpServers`, with the `${VAR}` references of their env and
 * headers (Claude expands them from its own env).
 */
function claudeMcp(file) {
  if (!file) return '';
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  const servers = Object.entries(doc?.mcpServers ?? {}).map(([name, def]) => {
    const values = [...Object.values(def?.env ?? {}), ...Object.values(def?.headers ?? {})].map(String);
    const env = values.flatMap((v) => [...v.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]));
    return { name, env };
  });
  return mcpSummary(servers);
}

/** The mock's long-lived token: the real format (`sk-ant-oat01-…`), never a real credential. */
export const MOCK_SETUP_TOKEN = `sk-ant-oat01-MOCK${'x'.repeat(60)}-mockAA`;

/**
 * `claude setup-token` (task 545): plays the screen Claude Code 2.1 draws in a pty — recorded on 2026-11-29 (spaces as
 * cursor moves, the URL inside an OSC 8 hyperlink, the "Paste code" prompt) — then reads the code (up to Enter, raw
 * in a TTY) and prints the long-lived token. `VIBEM_MOCK_SETUP_TOKEN=fail` (or a code without `#`) refuses the code.
 */
async function setupToken() {
  const sp = (text) => text.replace(/ /g, '\u001b[1C');
  const url =
    'https://claude.com/cai/oauth/authorize?code=true&client_id=mock&response_type=code&redirect_uri=' +
    'https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&state=mockstate';
  await writeLine(`\u001b7\u001b8${sp('Welcome to Claude Code v2.1.325-mock')}\r`);
  await writeLine(
    sp('This will guide you through long-lived (1-year) auth token setup for your Claude account.') + '\r',
  );
  await writeLine(sp("Browser didn't open? Use the url below to sign in (c to copy)") + '\r');
  await writeLine(`\u001b]8;id=mock;${url}\u0007${url}\u001b]8;;\u0007\r`);
  await writeLine(sp('Paste code here if prompted > ') + '\r');
  const code = await readCode();
  if (process.env.VIBEM_MOCK_SETUP_TOKEN === 'fail' || !code.includes('#')) {
    await writeLine(sp('OAuth error: Invalid code. Please make sure the full code was copied') + '\r');
    return 1;
  }
  await writeLine(sp('✓ Long-lived authentication token created successfully!') + '\r');
  await writeLine(sp('Your OAuth token (valid for 1 year):') + '\r');
  await writeLine(`${MOCK_SETUP_TOKEN}\r`);
  await writeLine(sp("Store this token securely. You won't be able to see it again.") + '\r');
  return 0;
}

/** One line of input up to CR/LF; raw mode in a TTY (the real CLI is an Ink app). */
async function readCode() {
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  let buf = '';
  for await (const chunk of process.stdin) {
    buf += chunk;
    const end = buf.search(/[\r\n]/);
    if (end >= 0) {
      process.stdin.pause();
      return buf.slice(0, end).trim();
    }
  }
  return buf.trim();
}
