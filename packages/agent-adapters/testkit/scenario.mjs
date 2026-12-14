/**
 * Scenario DSL of the provider test kit (SPEC §17.31, task 216): loading, validation and normalisation of YAML/JSON
 * scenarios, turn selection and per-session state for resume. See README.md for the DSL.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

export const SCENARIO_DIR = join(dirname(fileURLToPath(import.meta.url)), 'scenarios');
export const DEFAULT_SCENARIO = 'happy';

/** Steps that end the turn (and the process); everything after them is ignored. */
export const TERMINAL_STEPS = new Set(['limit', 'credits', 'auth', 'error', 'crash', 'interrupt', 'hang']);

/**
 * Resolves `VIBEM_MOCK_SCENARIO`: inline YAML/JSON (contains a newline or starts with `{`), a file path (contains `/`
 * or ends in .yaml/.yml/.json; relative to `baseDir`), or the name of a built-in scenario in `scenarios/`.
 * @param {string | undefined} ref
 * @param {string} baseDir
 * @returns {{ id: string, scenario: Scenario }}
 */
export function loadScenario(ref, baseDir = process.cwd()) {
  const value = ref?.trim() ? ref : DEFAULT_SCENARIO;
  if (value.includes('\n') || value.trimStart().startsWith('{')) {
    return { id: `inline:${hash(value)}`, scenario: parseScenario(value, 'inline scenario') };
  }
  const path =
    value.includes('/') || /\.(ya?ml|json)$/i.test(value)
      ? isAbsolute(value)
        ? value
        : resolve(baseDir, value)
      : join(SCENARIO_DIR, `${value}.yaml`);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`mock: scenario not found: ${value} (${path})`);
  }
  return { id: path, scenario: parseScenario(text, path) };
}

/**
 * @typedef {{ type: string, [k: string]: unknown }} Step
 * @typedef {{ match?: RegExp, steps: Step[], usage?: Record<string, number>, result?: string }} Turn
 * @typedef {{ name: string, model?: string, sessionId?: string, files?: Record<string, string>, turns: Turn[] }} Scenario
 */

/**
 * @param {string} text
 * @param {string} where
 * @returns {Scenario}
 */
export function parseScenario(text, where = 'scenario') {
  let doc;
  try {
    doc = YAML.parse(text);
  } catch (err) {
    throw new Error(`mock: ${where}: invalid YAML: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  if (!isObj(doc)) throw new Error(`mock: ${where}: a scenario is a mapping`);
  const rawTurns = doc.turns ?? (doc.steps ? [{ steps: doc.steps }] : []);
  if (!Array.isArray(rawTurns)) throw new Error(`mock: ${where}: turns must be a list`);
  return {
    name: typeof doc.name === 'string' ? doc.name : 'unnamed',
    ...(typeof doc.model === 'string' ? { model: doc.model } : {}),
    ...(typeof doc.session_id === 'string' ? { sessionId: doc.session_id } : {}),
    ...(doc.files !== undefined ? { files: files(doc.files, `${where}: files`) } : {}),
    turns: rawTurns.map((t, i) => normaliseTurn(t, `${where}: turns[${i}]`)),
  };
}

/** @returns {Turn} */
function normaliseTurn(raw, where) {
  if (Array.isArray(raw)) raw = { steps: raw };
  if (!isObj(raw)) throw new Error(`mock: ${where}: a turn is a mapping with steps`);
  if (!Array.isArray(raw.steps)) throw new Error(`mock: ${where}: steps must be a list`);
  /** @type {Turn} */
  const turn = { steps: raw.steps.map((s, i) => normaliseStep(s, `${where}.steps[${i}]`)) };
  if (typeof raw.match === 'string') turn.match = new RegExp(raw.match, 'i');
  if (isObj(raw.usage)) turn.usage = numbers(raw.usage, `${where}.usage`);
  if (typeof raw.result === 'string') turn.result = raw.result;
  return turn;
}

const STEP_KEYS = [
  'text',
  'thinking',
  'shell',
  'bash',
  'commit',
  'vibem',
  'write',
  'edit',
  'read',
  'mcp',
  'subagent',
  'context',
  'delay',
  'limit',
  'credits',
  'auth',
  'error',
  'crash',
  'interrupt',
  'hang',
  'huge',
  'malformed',
  'raw',
];

/** @returns {Step} */
export function normaliseStep(raw, where = 'step') {
  if (typeof raw === 'string') return { type: 'text', text: raw };
  if (!isObj(raw)) throw new Error(`mock: ${where}: a step is a mapping like {text: ...}`);
  const keys = Object.keys(raw).filter((k) => STEP_KEYS.includes(k));
  if (keys.length !== 1) {
    throw new Error(`mock: ${where}: a step needs exactly one of ${STEP_KEYS.join(', ')} (got ${Object.keys(raw)})`);
  }
  const key = /** @type {string} */ (keys[0]);
  const v = raw[key];
  const opts = isObj(v) ? v : {};
  switch (key) {
    case 'text':
    case 'thinking':
      return { type: key, text: str(v, `${where}.${key}`) };
    case 'shell':
    case 'bash':
      return {
        type: 'shell',
        command: typeof v === 'string' ? v : str(opts.command, `${where}.${key}.command`),
        ...(typeof opts.timeout_ms === 'number' ? { timeoutMs: opts.timeout_ms } : {}),
        ...(typeof opts.description === 'string' ? { description: opts.description } : {}),
      };
    case 'commit':
      return {
        type: 'shell',
        command: `git add -A && git commit -q -m ${shellQuote(str(v, `${where}.commit`))}`,
        description: 'Commit changes',
      };
    case 'vibem':
      return { type: 'shell', command: `vibem ${str(v, `${where}.vibem`)}` };
    case 'write':
      return {
        type: 'write',
        path: str(opts.path, `${where}.write.path`),
        content: str(opts.content ?? '', 'content'),
      };
    case 'edit':
      return {
        type: 'edit',
        path: str(opts.path, `${where}.edit.path`),
        old: str(opts.old, `${where}.edit.old`),
        new: str(opts.new ?? '', `${where}.edit.new`),
        all: opts.all === true,
      };
    case 'read':
      return { type: 'read', path: typeof v === 'string' ? v : str(opts.path, `${where}.read.path`) };
    case 'mcp':
      return {
        type: 'mcp',
        server: str(opts.server, `${where}.mcp.server`),
        tool: str(opts.tool, `${where}.mcp.tool`),
        args: isObj(opts.args) ? opts.args : {},
        result: typeof opts.result === 'string' ? opts.result : 'ok',
      };
    case 'subagent': {
      if (!Array.isArray(opts.steps)) throw new Error(`mock: ${where}.subagent.steps must be a list`);
      return {
        type: 'subagent',
        description: typeof opts.description === 'string' ? opts.description : 'Subagent task',
        prompt: typeof opts.prompt === 'string' ? opts.prompt : '',
        agent: typeof opts.agent === 'string' ? opts.agent : 'general-purpose',
        ...(typeof opts.model === 'string' ? { model: opts.model } : {}),
        steps: opts.steps.map((s, i) => {
          const step = normaliseStep(s, `${where}.subagent.steps[${i}]`);
          if (TERMINAL_STEPS.has(step.type) || step.type === 'subagent') {
            throw new Error(`mock: ${where}.subagent: ${step.type} is not allowed inside a subagent`);
          }
          return step;
        }),
        ...(typeof opts.result === 'string' ? { result: opts.result } : {}),
      };
    }
    case 'delay':
      return { type: 'delay', ms: num(v, `${where}.delay`) };
    case 'context':
      // A model call whose context is this many tokens (task VM-1679: context thresholds); Claude only.
      return { type: 'context', tokens: num(v, `${where}.context`) };
    case 'limit':
      return {
        type: 'limit',
        window: typeof opts.window === 'string' ? opts.window : 'five_hour',
        ...(opts.resets_at !== undefined ? { resetsAt: epochOf(opts.resets_at, `${where}.limit.resets_at`) } : {}),
        ...(typeof opts.resets_in_minutes === 'number' ? { resetsInMinutes: opts.resets_in_minutes } : {}),
        ...(typeof opts.message === 'string' ? { message: opts.message } : {}),
      };
    case 'credits':
      return { type: 'credits', ...(typeof opts.message === 'string' ? { message: opts.message } : {}) };
    case 'auth': {
      const variant = typeof v === 'string' ? v : typeof opts.variant === 'string' ? opts.variant : 'invalid';
      if (variant !== 'invalid' && variant !== 'refresh_used') {
        throw new Error(`mock: ${where}.auth: variant is invalid | refresh_used`);
      }
      return { type: 'auth', variant, ...(typeof opts.message === 'string' ? { message: opts.message } : {}) };
    }
    case 'error':
      return { type: 'error', message: typeof v === 'string' ? v : str(opts.message, `${where}.error.message`) };
    case 'crash':
      return {
        type: 'crash',
        exit: typeof v === 'number' ? v : typeof opts.exit === 'number' ? opts.exit : 1,
        stderr: typeof opts.stderr === 'string' ? opts.stderr : 'mock: simulated crash',
      };
    case 'interrupt':
      // The CLI ended mid tool use (VM-1774): a Bash call, then Claude Code's `[ede_diagnostic] … stop_reason=tool_use`
      // error result, as when the process is ended while a tool runs.
      return {
        type: 'interrupt',
        command: typeof v === 'string' ? v : typeof opts.command === 'string' ? opts.command : 'sleep 600',
        exit: typeof opts.exit === 'number' ? opts.exit : 1,
      };
    case 'hang':
      return { type: 'hang' };
    case 'huge':
      return {
        type: 'huge',
        bytes: typeof v === 'number' ? v : typeof opts.bytes === 'number' ? opts.bytes : 1_000_000,
        as: opts.as === 'text' ? 'text' : 'tool',
      };
    case 'malformed':
      return { type: 'raw', line: typeof v === 'string' ? v : '{"type":"assistant","message":{"content":[{"type":"te' };
    case 'raw':
      return { type: 'raw', line: str(v, `${where}.raw`) };
  }
  throw new Error(`mock: ${where}: unknown step`);
}

/**
 * Picks the next turn for a prompt: the first unplayed turn whose `match` fits, else the first unplayed turn without
 * `match`; when all are played, a plain "Done." turn.
 * @param {Scenario} scenario
 * @param {number[]} played
 * @param {string} prompt
 * @returns {{ index: number, turn: Turn }}
 */
export function nextTurn(scenario, played, prompt) {
  const open = scenario.turns.map((turn, index) => ({ turn, index })).filter((t) => !played.includes(t.index));
  const hit =
    open.find((t) => t.turn.match && t.turn.match.test(prompt)) ?? open.find((t) => t.turn.match === undefined);
  return hit ?? { index: -1, turn: { steps: [{ type: 'text', text: 'Done.' }] } };
}

/** Replaces `{{prompt}}`, `{{session}}`, `{{cwd}}`, `{{turn}}` and `{{env.NAME}}` in every string of a step. */
export function render(value, vars) {
  if (typeof value === 'string') {
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (all, key) => {
      if (key.startsWith('env.')) return process.env[key.slice(4)] ?? '';
      return key in vars ? String(vars[key]) : all;
    });
  }
  if (Array.isArray(value)) return value.map((v) => render(v, vars));
  if (value instanceof RegExp) return value;
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, vars)]));
  return value;
}

/**
 * Session state for resume, kept like the real CLIs keep theirs: per account dir. `VIBEM_MOCK_STATE_DIR` wins, then
 * `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, then `~/.vibem-mock/<provider>` (never the real `~/.claude` / `~/.codex`).
 * @param {'claude' | 'codex'} provider
 */
export function stateDir(provider) {
  if (process.env.VIBEM_MOCK_STATE_DIR) return process.env.VIBEM_MOCK_STATE_DIR;
  const account = provider === 'claude' ? process.env.CLAUDE_CONFIG_DIR : process.env.CODEX_HOME;
  return account ? join(account, 'mock-sessions') : join(homedir(), '.vibem-mock', provider);
}

/**
 * @typedef {{ scenario: string, played: number[], usage: Record<string, Record<string, number>> }} SessionState
 * @returns {SessionState | null}
 */
export function readSession(provider, id) {
  try {
    return JSON.parse(readFileSync(join(stateDir(provider), `${safeId(id)}.json`), 'utf8'));
  } catch {
    return null;
  }
}

/** @param {SessionState} state */
export function writeSession(provider, id, state) {
  const dir = stateDir(provider);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${safeId(id)}.json`), `${JSON.stringify(state)}\n`);
}

export function shellQuote(s) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function safeId(id) {
  return id.replace(/[^\w.-]/g, '_');
}

function epochOf(v, where) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return Math.floor(Date.parse(v) / 1000);
  throw new Error(`mock: ${where}: epoch seconds or an ISO time`);
}

/** `files:` (task 217): relative path → content, the workspace a new session starts with. */
function files(v, where) {
  if (!isObj(v)) throw new Error(`mock: ${where}: a mapping of relative path → content`);
  /** @type {Record<string, string>} */
  const out = {};
  for (const [path, content] of Object.entries(v)) {
    if (!path || isAbsolute(path) || path.split('/').includes('..')) {
      throw new Error(`mock: ${where}: ${path} must be a relative path inside the working directory`);
    }
    out[path] = str(content ?? '', `${where}.${path}`);
  }
  return out;
}

function numbers(o, where) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const [k, v] of Object.entries(o)) out[k] = num(v, `${where}.${k}`);
  return out;
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function str(v, where) {
  if (typeof v !== 'string') throw new Error(`mock: ${where}: expected a string`);
  return v;
}

function num(v, where) {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`mock: ${where}: expected a number`);
  return v;
}

function hash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}
