/**
 * Mock `codex` (Codex CLI) for the provider test kit (SPEC §17.31, task 216). Flag-compatible with the options the
 * adapter uses (`codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check -m … -c … --color
 * never -C <cwd> -` and `codex exec resume … <id> -`), emitting `exec --json` events in the shapes of the fixtures
 * (test/fixtures/codex). The prompt (stdin with `-`) plays one scenario turn.
 */
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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
import { shellQuote } from './scenario.mjs';
import {
  MockSession,
  UnknownSessionError,
  logInvocation,
  many,
  mcpSummary,
  one,
  parseArgs,
  readAllStdin,
} from './session.mjs';

export const CODEX_MOCK_VERSION = 'codex-cli mock';

const VALUES = [
  '--model',
  '--config',
  '--color',
  '--cd',
  '--sandbox',
  '--profile',
  '--image',
  '--output-last-message',
  '--output-schema',
  '--add-dir',
];
const FLAGS = [
  '--json',
  '--experimental-json',
  '--dangerously-bypass-approvals-and-sandbox',
  '--skip-git-repo-check',
  '--full-auto',
  '--oss',
  '--last',
  '--include-plan-tool',
  '--help',
];
const ALIASES = {
  '-m': '--model',
  '-c': '--config',
  '-C': '--cd',
  '-s': '--sandbox',
  '-p': '--profile',
  '-i': '--image',
  '-o': '--output-last-message',
  '-h': '--help',
};
const LIMIT_TEXT =
  "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again in";

/** @param {string[]} argv arguments after the binary */
export async function runCodex(argv) {
  if (argv[0] === '--version' || argv[0] === '-V') {
    await writeLine(CODEX_MOCK_VERSION);
    return 0;
  }
  if (argv[0] === 'login') return login(argv.slice(1));
  if (argv[0] !== 'exec' && argv[0] !== 'e') {
    return fail(
      `mock codex: only \`codex exec\` and \`codex login --device-auth\` are supported (got ${argv[0] ?? 'no subcommand'})`,
      2,
    );
  }
  let rest = argv.slice(1);
  const resume = rest.includes('resume');
  if (resume) rest = rest.filter((a, i) => !(a === 'resume' && i === rest.indexOf('resume')));
  const parsed = parseArgs(rest, { values: VALUES, flags: FLAGS, aliases: ALIASES });
  if (parsed.error) {
    return fail(`error: unexpected argument '${parsed.error}' found\n\nUsage: codex exec [OPTIONS] [PROMPT]`, 2);
  }
  const { opts, positional } = parsed;
  if (opts['--help']) {
    await writeLine('Usage: codex exec [OPTIONS] [PROMPT]  (VibeMachine mock)');
    return 0;
  }
  const baseDir = process.cwd();
  const cd = one(opts['--cd']);
  if (cd) {
    try {
      process.chdir(resolve(baseDir, cd));
    } catch {
      return fail(`Error: failed to change directory to ${cd}`);
    }
  }
  const cwd = process.cwd();
  if (!opts['--skip-git-repo-check'] && !insideGitRepo(cwd)) {
    return fail('Not inside a trusted directory and --skip-git-repo-check was not specified.');
  }
  const config = Object.fromEntries(
    many(opts['--config']).map((kv) => {
      const eq = kv.indexOf('=');
      return [kv.slice(0, eq), kv.slice(eq + 1)];
    }),
  );
  const effort = config.model_reasoning_effort?.replace(/^"|"$/g, '');
  if (effort && !['minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort)) {
    return fail(`Error loading config: unknown variant \`${effort}\` for model_reasoning_effort`);
  }

  const mcp = codexMcp(config);

  const resumeId = resume && !opts['--last'] ? positional.shift() : undefined;
  if (resume && !resumeId && !opts['--last']) return fail('error: a session id or --last is required', 2);
  let session;
  try {
    session = new MockSession('codex', { ...(resumeId ? { resumeId } : {}), newId: uuidv7, baseDir, mcp });
  } catch (err) {
    if (err instanceof UnknownSessionError) {
      return fail(`Error: thread/resume failed: no rollout found for thread id ${err.sessionId}`);
    }
    return fail(err instanceof Error ? err.message : String(err));
  }
  const arg = positional[0];
  const prompt = (arg === undefined || arg === '-' ? await readAllStdin() : arg).trim();
  if (!prompt) return fail('No prompt provided. Either specify one as an argument or pipe the prompt into stdin.');
  logInvocation({ provider: 'codex', argv, cwd, session: session.id, scenario: session.state.scenario, prompt, mcp });

  const json = Boolean(opts['--json'] || opts['--experimental-json']);
  const out = new CodexStream(session, json);
  const code = await out.turn(prompt, cwd);
  const lastFile = one(opts['--output-last-message']);
  if (lastFile && out.lastText) writeFileSync(resolve(cwd, lastFile), out.lastText);
  return code;
}

function insideGitRepo(cwd) {
  try {
    execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  return code;
}

/** Codex thread ids are UUIDv7. */
function uuidv7() {
  const b = randomBytes(16);
  const ms = BigInt(Date.now());
  for (let i = 0; i < 6; i++) b[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

class CodexStream {
  constructor(session, json) {
    this.session = session;
    this.json = json;
    this.items = 0;
    this.lastText = '';
  }

  async emit(event, human) {
    if (this.json) await writeLine(JSON.stringify(event));
    else if (human) await writeLine(human);
  }

  itemId() {
    return `item_${this.items++}`;
  }

  async turn(prompt, cwd) {
    const turn = this.session.take(prompt, cwd);
    this.output = 0;
    await this.emit({ type: 'thread.started', thread_id: this.session.id });
    await this.emit({ type: 'turn.started' });
    // A turn that hits a usage limit reports that window used up (VM-1464), like the real CLI after a limit.
    const limit = turn.steps.find((s) => s.type === 'limit');
    this.limitReset = limit ? limitResetsAt(limit) : undefined;
    writeRollout(this.session.id, limit && { window: limit.window, resetsAt: this.limitReset });
    for (const step of turn.steps) {
      const code = await this.step(step, cwd);
      if (code !== undefined) {
        this.session.save();
        return code;
      }
    }
    const t = turn.usage ?? {};
    // OpenAI counts cache reads and writes inside input_tokens; codex-cli ≥ 0.172 always reports the writes.
    const input = (t.input ?? tokens(prompt) + 1000) + (t.cache_read ?? 0) + (t.cache_write ?? 0);
    const usage = {
      input_tokens: input,
      cached_input_tokens: t.cache_read ?? 0,
      cache_write_input_tokens: t.cache_write ?? 0,
      output_tokens: t.output ?? this.output + (t.reasoning ?? 0),
      reasoning_output_tokens: t.reasoning ?? 0,
    };
    // Like the real CLI (VM-2252): the running total of the thread, over every process that resumed it.
    this.session.addUsage('', usage);
    await this.emit({ type: 'turn.completed', usage: this.session.state.usage[''] });
    this.session.save();
    return 0;
  }

  /** @returns {Promise<number | undefined>} */
  async step(step, cwd) {
    switch (step.type) {
      case 'text':
        await this.message(step.text);
        return;
      case 'context':
        return; // Claude only (VM-1679)
      case 'thinking':
        this.output += tokens(step.text);
        await this.emit({ type: 'item.completed', item: { id: this.itemId(), type: 'reasoning', text: step.text } });
        return;
      case 'shell': {
        const r = await this.command(step.command, () =>
          runShell(step.command, { cwd, ...(step.timeoutMs ? { timeoutMs: step.timeoutMs } : {}) }),
        );
        return r;
      }
      case 'read':
        return this.command(`cat ${shellQuote(step.path)}`, async () => {
          const r = readFile(cwd, step.path);
          return r.error
            ? { output: `cat: ${step.path}: No such file or directory\n`, isError: true, exitCode: 1 }
            : { output: r.content ?? '', isError: false, exitCode: 0 };
        });
      case 'write': {
        const r = writeFile(cwd, step.path, step.content);
        await this.fileChange(r.path, r.created ? 'add' : 'update', 'completed');
        return;
      }
      case 'edit': {
        const r = editFile(cwd, step.path, step.old, step.new, step.all);
        await this.fileChange(r.path, 'update', r.error ? 'failed' : 'completed');
        return;
      }
      case 'mcp': {
        const id = this.itemId();
        const item = { id, type: 'mcp_tool_call', server: step.server, tool: step.tool, arguments: step.args };
        await this.emit({ type: 'item.started', item: { ...item, status: 'in_progress' } });
        await this.emit({
          type: 'item.completed',
          item: { ...item, result: { content: [{ type: 'text', text: step.result }] }, status: 'completed' },
        });
        return;
      }
      case 'subagent':
        // `codex exec` has no sub-agents: the nested work happens inline.
        for (const s of step.steps) await this.step(s, cwd);
        if (step.result) await this.message(step.result);
        return;
      case 'delay':
        await sleep(delayMs(step.ms));
        return;
      case 'huge':
        if (step.as === 'text') await this.message(filler(step.bytes));
        else {
          await this.command(`cat huge-output-${step.bytes}.log`, async () => ({
            output: filler(step.bytes),
            isError: false,
            exitCode: 0,
          }));
        }
        return;
      case 'raw':
        await writeLine(step.line);
        return;
      case 'limit': {
        const resetsAt = this.limitReset ?? limitResetsAt(step);
        return this.failTurn(step.message ?? `${LIMIT_TEXT} ${relative(resetsAt - Date.now() / 1000)}.`);
      }
      case 'credits':
        return this.failTurn(
          step.message ?? 'You exceeded your current quota, please check your plan and billing details.',
        );
      case 'auth': {
        const text =
          step.message ??
          (step.variant === 'refresh_used'
            ? 'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.'
            : 'unexpected status 401 Unauthorized: Your authentication token is invalid. Please log out and sign in again.');
        // As recorded (fixtures/codex/auth-failed.jsonl): transport retries, a fallback warning item, the final error.
        const why = 'workspace routing discovery unauthorized (401)';
        for (let i = 2; i <= 5; i++) await this.emit({ type: 'error', message: `Reconnecting... ${i}/5 (${why})` });
        await this.emit({
          type: 'item.completed',
          item: {
            id: this.itemId(),
            type: 'error',
            message: `Falling back from WebSockets to HTTPS transport. ${why}`,
          },
        });
        for (let i = 1; i <= 5; i++) await this.emit({ type: 'error', message: `Reconnecting... ${i}/5 (${why})` });
        return this.failTurn(text);
      }
      case 'error':
        return this.failTurn(step.message);
      case 'crash':
        process.stderr.write(`${step.stderr}\n`);
        return step.exit;
      case 'interrupt':
        // Codex has no such diagnostic (VM-1774): the process just ends mid work.
        process.stderr.write('mock: interrupted mid tool use\n');
        return step.exit;
      case 'hang':
        return hangForever();
    }
    return;
  }

  async message(text) {
    this.lastText = text;
    this.output += tokens(text);
    await this.emit({ type: 'item.completed', item: { id: this.itemId(), type: 'agent_message', text } }, text);
  }

  async command(cmd, run) {
    const id = this.itemId();
    const command = `bash -lc ${shellQuote(cmd)}`;
    this.output += tokens(command);
    await this.emit(
      {
        type: 'item.started',
        item: { id, type: 'command_execution', command, aggregated_output: '', exit_code: null, status: 'in_progress' },
      },
      `exec ${command}`,
    );
    const r = await run();
    await this.emit({
      type: 'item.completed',
      item: {
        id,
        type: 'command_execution',
        command,
        aggregated_output: r.output,
        exit_code: r.exitCode,
        status: r.isError ? 'failed' : 'completed',
      },
    });
    return undefined;
  }

  async fileChange(path, kind, status) {
    this.output += 20;
    await this.emit(
      { type: 'item.completed', item: { id: this.itemId(), type: 'file_change', changes: [{ path, kind }], status } },
      `file ${kind}: ${path}`,
    );
  }

  async failTurn(message) {
    await this.emit({ type: 'error', message });
    await this.emit({ type: 'turn.failed', error: { message } });
    if (!this.json) process.stderr.write(`ERROR: ${message}\n`);
    return 1;
  }
}

/** `2 hours 15 minutes` like Codex's "try again in …". */
function relative(seconds) {
  const total = Math.max(1, Math.round(seconds / 60));
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  const part = (n, unit) => (n ? `${n} ${unit}${n === 1 ? '' : 's'}` : '');
  return [part(d, 'day'), part(h, 'hour'), part(m, 'minute')].filter(Boolean).join(' ');
}

/**
 * `codex login --device-auth` (task 281): prints the verification URL and a one-time code the way codex-cli 0.172 does
 * (ANSI colours included), then "polls" for `VIBEM_MOCK_LOGIN_MS` (default 300 ms) and writes `$CODEX_HOME/auth.json`.
 * `VIBEM_MOCK_LOGIN=fail` ends with an error instead (the owner did not confirm in time).
 * @param {string[]} args
 */
async function login(args) {
  if (args[0] !== '--device-auth') return fail('mock codex: only `codex login --device-auth` is supported', 2);
  const home = process.env.CODEX_HOME;
  if (!home) return fail('mock codex: CODEX_HOME is not set', 2);
  await writeLine('Welcome to Codex [v0.172.0-mock]');
  await writeLine('Follow these steps to sign in with ChatGPT using device code authorization:');
  await writeLine('1. Open this link in your browser and sign in to your account');
  await writeLine('   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m');
  await writeLine('2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m');
  await writeLine('   \u001b[94mMOCK-4F2K9\u001b[0m');
  await sleep(Number(process.env.VIBEM_MOCK_LOGIN_MS ?? 300));
  if (process.env.VIBEM_MOCK_LOGIN === 'fail') return fail('Error logging in with device code: device code expired', 1);
  writeFileSync(
    resolve(home, 'auth.json'),
    JSON.stringify({
      OPENAI_API_KEY: null,
      tokens: { access_token: 'mock', refresh_token: 'mock' },
      last_refresh: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  await writeLine('Successfully logged in');
  return 0;
}

/**
 * `{{mcp}}` of the `-c mcp_servers.<name>={…}` overrides (task 292): the variables named by `env_vars`,
 * `bearer_token_env_var` and `env_http_headers` must be in the CLI's env.
 */
function codexMcp(config) {
  const servers = Object.entries(config)
    .filter(([k]) => /^mcp_servers\.[A-Za-z0-9_-]+$/.test(k))
    .map(([k, v]) => {
      const env = [];
      const list = /env_vars\s*=\s*\[([^\]]*)\]/.exec(v);
      if (list) env.push(...[...list[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]));
      const bearer = /bearer_token_env_var\s*=\s*"([^"]+)"/.exec(v);
      if (bearer) env.push(bearer[1]);
      const headers = /env_http_headers\s*=\s*\{([^}]*)\}/.exec(v);
      if (headers) env.push(...[...headers[1].matchAll(/=\s*"([^"]+)"/g)].map((m) => m[1]));
      return { name: k.slice('mcp_servers.'.length), env };
    });
  return mcpSummary(servers);
}

/** Epoch seconds a `limit` step resets at: its own, else `resetsInMinutes` (default 150) from the next minute. */
function limitResetsAt(step) {
  return step.resetsAt ?? Math.ceil(Date.now() / 60_000) * 60 + (step.resetsInMinutes ?? 150) * 60;
}

/**
 * Like the real CLI (task 540): the session's rollout under `$CODEX_HOME/sessions/YYYY/MM/DD/` gets a `token_count`
 * event with the account's rate limits (`VIBEM_MOCK_CODEX_USED` = primary used percent, default 12). A turn with a
 * `limit` step reports its window (`five_hour` = primary, `seven_day` = secondary) at 100 % until the limit's reset.
 */
function writeRollout(threadId, limit) {
  const home = process.env.CODEX_HOME;
  if (!home) return;
  try {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const dir = join(home, 'sessions', String(now.getUTCFullYear()), pad(now.getUTCMonth() + 1), pad(now.getUTCDate()));
    mkdirSync(dir, { recursive: true });
    const secs = Math.floor(now.getTime() / 1000);
    const used = (window, percent, resetsAt) =>
      limit?.window === window
        ? { used_percent: 100, resets_at: limit.resetsAt }
        : { used_percent: percent, resets_at: resetsAt };
    const event = {
      timestamp: now.toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: null,
        rate_limits: {
          limit_id: 'codex',
          primary: {
            ...used('five_hour', Number(process.env.VIBEM_MOCK_CODEX_USED ?? '12'), secs + 3 * 3600),
            window_minutes: 300,
          },
          secondary: { ...used('seven_day', 19, secs + 4 * 86400), window_minutes: 10080 },
          plan_type: 'plus',
        },
      },
    };
    appendFileSync(
      join(dir, `rollout-${now.toISOString().slice(0, 19).replace(/:/g, '-')}-${threadId}.jsonl`),
      `${JSON.stringify(event)}\n`,
    );
  } catch {
    // a read-only CODEX_HOME: no rollout, like a CLI that cannot write its session
  }
}
