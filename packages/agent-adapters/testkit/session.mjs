/** Session handling shared by the mock CLIs: scenario + resume state + invocation log. */
import { appendFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { writeFile } from './actions.mjs';
import { loadScenario, nextTurn, readSession, render, writeSession } from './scenario.mjs';

export class MockSession {
  /**
   * @param {'claude' | 'codex'} provider
   * @param {{ resumeId?: string, sessionId?: string, newId: () => string, baseDir: string, mcp?: string }} opts
   */
  constructor(provider, { resumeId, sessionId, newId, baseDir, mcp }) {
    this.provider = provider;
    /** `{{mcp}}`: the MCP servers the CLI was given (see {@link mcpSummary}). */
    this.mcp = mcp ?? '';
    const { id: scenarioId, scenario } = loadScenario(process.env.VIBEM_MOCK_SCENARIO, baseDir);
    this.scenario = scenario;
    if (resumeId) {
      const state = readSession(provider, resumeId);
      if (!state) throw new UnknownSessionError(resumeId);
      // A different scenario on resume starts that scenario from its first turn.
      this.state =
        state.scenario === scenarioId ? state : { scenario: scenarioId, played: [], usage: state.usage ?? {} };
      this.id = resumeId;
    } else {
      this.state = { scenario: scenarioId, played: [], usage: {} };
      this.id = sessionId ?? scenario.sessionId ?? newId();
    }
    this.turnNo = this.state.played.length;
  }

  /** The next turn for a prompt, rendered with the session's variables; marks it played. */
  take(prompt, cwd) {
    // A new session starts in the scenario's workspace (`files:`, task 217); existing files are left alone.
    if (this.state.played.length === 0 && this.turnNo === 0 && this.scenario.files) {
      for (const [path, content] of Object.entries(this.scenario.files)) {
        if (!existsSync(resolve(cwd, path))) writeFile(cwd, path, content);
      }
    }
    const { index, turn } = nextTurn(this.scenario, this.state.played, prompt);
    if (index >= 0) this.state.played.push(index);
    this.turnNo += 1;
    const vars = { prompt, session: this.id, cwd, turn: this.turnNo, mcp: this.mcp };
    return { ...turn, steps: turn.steps.map((s) => render(s, vars)) };
  }

  /** Adds this turn's usage to the session totals (Claude reports cumulative `modelUsage`). */
  addUsage(model, usage) {
    const total = (this.state.usage[model] ??= {});
    for (const [k, v] of Object.entries(usage)) total[k] = (total[k] ?? 0) + v;
  }

  save() {
    writeSession(this.provider, this.id, this.state);
  }
}

export class UnknownSessionError extends Error {
  constructor(id) {
    super(`unknown session ${id}`);
    this.sessionId = id;
  }
}

/**
 * The MCP servers a mock CLI was configured with (task 292), sorted: `name` when every env variable the server needs
 * is set in the CLI's env, else `name!missing:VAR`; comma-separated, '' without servers.
 * @param {{ name: string, env: string[] }[]} servers
 */
export function mcpSummary(servers) {
  return servers
    .map(({ name, env }) => {
      const missing = env.find((k) => !process.env[k]);
      return missing ? `${name}!missing:${missing}` : name;
    })
    .sort()
    .join(',');
}

/** `VIBEM_MOCK_LOG=<file>`: one JSON line per invocation (argv, cwd, prompts) for test assertions. */
export function logInvocation(record) {
  const file = process.env.VIBEM_MOCK_LOG;
  if (!file) return;
  try {
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
  } catch {
    // Logging must never break a run.
  }
}

/** Reads all of stdin as text ('' when stdin is a TTY or closed). */
export async function readAllStdin() {
  if (process.stdin.isTTY) return '';
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/** Yields stdin line by line as it arrives (stream-json input). */
export async function* stdinLines() {
  if (process.stdin.isTTY) return;
  process.stdin.setEncoding('utf8');
  let buf = '';
  for await (const chunk of process.stdin) {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      yield buf.slice(0, nl);
      buf = buf.slice(nl + 1);
    }
  }
  if (buf.trim()) yield buf;
}

/** Parses `--opt value`, `--opt=value` and flags against a spec; unknown options are reported, not guessed. */
export function parseArgs(argv, { values, flags, aliases = {} }) {
  /** @type {Record<string, string | string[] | true>} */
  const opts = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = /** @type {string} */ (argv[i]);
    if (arg === '-' || !arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const rawName = eq > 0 ? arg.slice(0, eq) : arg;
    const name = aliases[rawName] ?? rawName;
    if (flags.includes(name)) {
      opts[name] = true;
    } else if (values.includes(name)) {
      const v = eq > 0 ? arg.slice(eq + 1) : argv[++i];
      if (v === undefined) return { error: `option '${rawName}' argument missing`, opts, positional };
      const prev = opts[name];
      opts[name] = prev === undefined ? v : [...(Array.isArray(prev) ? prev : [String(prev)]), v];
    } else {
      return { error: rawName, opts, positional };
    }
  }
  return { opts, positional };
}

export const one = (v) => (Array.isArray(v) ? v[v.length - 1] : typeof v === 'string' ? v : undefined);
export const many = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []);
