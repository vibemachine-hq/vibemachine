/**
 * Tool calls of a raw provider transcript (task VM-811; port of docs/research/vm-801/controller-scan.mjs): parses
 * Claude stream-json and Codex `exec --json` lines into tool calls with their results, and scans a run for tool
 * statistics, shell workarounds, `vibem` errors and retries. Used by `vibem run log --tools|--errors` and
 * `vibem run scan`. Zod-free (the CLI loads it through `@vibem/shared/light`). The lines come from the transcript store,
 * which redacts known secrets at ingestion; `redactLoose` additionally masks token-like values in what is printed.
 */

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** Called inside a sub-agent (Claude `parent_tool_use_id`). */
  sub?: boolean;
  /** Seq of the transcript entry that started the call (when the caller passes seqs). */
  seq?: number;
  result?: { text: string; isError: boolean };
}

export interface ParsedRun {
  provider: 'claude' | 'codex' | 'unknown';
  /** Claude's first `system/init` line. */
  init: Record<string, unknown> | null;
  calls: ToolCall[];
  /** Turns (`result` events). */
  resultEvents: number;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);

const SECRET_PATTERNS: [RegExp, string][] = [
  [/\bvbm_[A-Za-z0-9_-]{12,}/g, 'vbm_***'],
  [/\bvibem_[A-Za-z0-9_-]{12,}/g, 'vibem_***'],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})/g, 'gh*_***'],
  [/\b(sk-[A-Za-z0-9_-]{20,})/g, 'sk-***'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1***'],
  [/((?:token|password|secret|key)["']?\s*[=:]\s*["']?)[^\s"'&]{8,}/gi, '$1***'],
  [/\b[A-Fa-f0-9]{40,}\b/g, '<hex>'],
  [/\b[A-Za-z0-9+/]{48,}={0,2}/g, '<b64>'],
];

/** Masks token-like values (on top of the transcript store's redaction of known secrets). */
export function redactLoose(s: string): string {
  let out = s;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

/** One line, at most `n` characters. */
export function cutLine(s: string, n = 240): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/**
 * Tool calls in order with their results. Claude: assistant `tool_use` + user `tool_result`. Codex:
 * `command_execution` items become `Bash` calls (exit code ≠ 0 = error), `mcp_tool_call` items `mcp__<server>__<tool>`.
 * `seqs[i]` (optional) is the transcript seq of `lines[i]`.
 */
export function parseTranscript(lines: readonly string[], seqs?: readonly number[]): ParsedRun {
  const calls: ToolCall[] = [];
  const byId = new Map<string, ToolCall>();
  let init: Json | null = null;
  let provider: ParsedRun['provider'] | null = null;
  let resultEvents = 0;
  lines.forEach((line, i) => {
    let ev: Json | null;
    try {
      ev = obj(JSON.parse(line));
    } catch {
      return;
    }
    if (!ev) return;
    const seq = seqs?.[i];
    const at = seq === undefined ? {} : { seq };
    if (ev.type === 'system' && ev.subtype === 'init') {
      provider = 'claude';
      // A resumed session writes a new init line on every turn: keep the first.
      init ??= ev;
      return;
    }
    const content = obj(ev.message)?.content;
    if (ev.type === 'assistant' && Array.isArray(content)) {
      provider ??= 'claude';
      for (const c of content.map(obj)) {
        if (c?.type !== 'tool_use') continue;
        const call: ToolCall = {
          id: String(c.id),
          name: String(c.name),
          input: obj(c.input) ?? {},
          sub: ev.parent_tool_use_id != null,
          ...at,
        };
        calls.push(call);
        byId.set(call.id, call);
      }
      return;
    }
    if (ev.type === 'user' && Array.isArray(content)) {
      for (const c of content.map(obj)) {
        if (c?.type !== 'tool_result') continue;
        const call = byId.get(String(c.tool_use_id));
        if (!call) continue;
        const text = Array.isArray(c.content)
          ? c.content.map((p) => String(obj(p)?.text ?? '')).join('\n')
          : String(c.content ?? '');
        call.result = { text, isError: c.is_error === true };
      }
      return;
    }
    if (ev.type === 'result') {
      resultEvents++;
      return;
    }
    const it = obj(ev.item);
    if ((ev.type === 'item.completed' || ev.type === 'item.started') && it) {
      provider ??= 'codex';
      const id = String(it.id);
      let call = byId.get(id);
      if (!call) {
        if (it.type === 'command_execution') {
          const cmd = String(it.command ?? '').replace(/^(?:\/\S*\/)?bash -lc '([\s\S]*)'$/, '$1');
          call = { id, name: 'Bash', input: { command: cmd }, ...at };
        } else if (it.type === 'mcp_tool_call') {
          call = { id, name: `mcp__${String(it.server)}__${String(it.tool)}`, input: obj(it.arguments) ?? {}, ...at };
        } else if (it.type === 'web_search') {
          call = { id, name: 'WebSearch', input: { query: it.query }, ...at };
        } else if (it.type === 'file_change') {
          call = { id, name: 'Edit', input: { changes: it.changes }, ...at };
        } else return;
        calls.push(call);
        byId.set(id, call);
      }
      if (ev.type === 'item.completed') {
        if (it.type === 'command_execution') {
          const code = it.exit_code;
          call.result = { text: String(it.aggregated_output ?? ''), isError: code !== 0 && code != null };
        } else if (it.type === 'mcp_tool_call') {
          call.result = { text: JSON.stringify(it.result ?? it.error ?? ''), isError: it.status === 'failed' };
        } else if (it.type === 'file_change') {
          call.result = { text: String(it.status ?? ''), isError: it.status === 'failed' };
        }
      }
    }
  });
  return { provider: provider ?? 'unknown', init, calls, resultEvents };
}

/** The input shown for a call: the command, file, pattern, query or the JSON input, one line. */
export function callInput(call: ToolCall): string {
  const i = call.input;
  // Codex file changes: the paths.
  if (Array.isArray(i.changes)) return i.changes.map((c) => String(obj(c)?.path ?? '?')).join(' ');
  const v = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.query ?? i.url ?? i.skill ?? i.description;
  return typeof v === 'string' ? v : JSON.stringify(i);
}

/** The first meaningful line of a failed call's output (an error line when there is one). */
export function firstErrorLine(text: string): string {
  const m = CLI_ERROR.exec(text) ?? /^.*\b(error|failed|fatal|denied|not found|exception)\b.*$/im.exec(text);
  const line = m ? text.slice(m.index).split('\n')[0] : text.split('\n').find((l) => l.trim());
  return line ?? '';
}

/** `vibem run log --tools`: `#<seq> <name>  <input>  ok|error|…`. */
export function toolCallLine(call: ToolCall, width = 160): string {
  const state = !call.result ? 'no result' : call.result.isError ? 'error' : 'ok';
  const seq = call.seq === undefined ? '' : `#${call.seq} `;
  return `${seq}${call.name}${call.sub ? ' (subagent)' : ''}  ${cutLine(redactLoose(callInput(call)), width)}  ${state}`;
}

/** `vibem run log --errors`: the failed call and its first error line. */
export function toolErrorLine(call: ToolCall): string {
  const error = cutLine(redactLoose(firstErrorLine(call.result?.text ?? '')), 200) || '(no output)';
  return `${toolCallLine(call, 120)}: ${error}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Shell command classification

/** Splits a shell command into simple-command segments (`;`, `&&`, `||`, `|`, newlines; not inside quotes). */
export function shellSegments(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (q) {
      cur += ch;
      if (ch === q && cmd[i - 1] !== '\\') q = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      cur += ch;
      continue;
    }
    // `2>&1`, `&>file`, `>&2` are redirections, not separators.
    if (ch === '&' && (cmd[i - 1] === '>' || cmd[i + 1] === '>')) {
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '|' || ch === '&') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const SHELL_KEYWORDS = new Set([
  'for',
  'while',
  'until',
  'do',
  'done',
  'then',
  'fi',
  'if',
  'else',
  'elif',
  'in',
  '{',
  '}',
  '(',
  ')',
]);

/** The program of a segment (skips env assignments, `sudo`, `env`, `timeout <n>`, shell keywords). */
export function shellProgram(seg: string): { prog: string; rest: string[] } {
  const words = seg.replace(/^[({]\s*/, '').split(/\s+/);
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || ['sudo', 'env', 'exec', 'command', '!'].includes(w)) {
      i++;
      continue;
    }
    if (w === 'timeout') {
      i += 2;
      continue;
    }
    if (SHELL_KEYWORDS.has(w)) {
      i++;
      continue;
    }
    break;
  }
  const prog = (words[i] ?? '').replace(/^.*\//, '').replace(/^\$\(/, '');
  return { prog, rest: words.slice(i + 1) };
}

/** `<group> <sub>` of a vibem call (first non-flag words), e.g. `task show`, `run log`. */
export function vibemPath(rest: readonly string[]): string {
  const words: string[] = [];
  for (const w of rest) {
    if (w.startsWith('-') || w.startsWith('"') || w.startsWith("'") || /^[0-9A-Z]{8,}$/.test(w) || /[=/<>$]/.test(w))
      break;
    words.push(w);
    if (words.length === 2) break;
  }
  return words.join(' ') || '(none)';
}

const PLAIN_PROGS = new Set([
  'vibem',
  'cd',
  'echo',
  'printf',
  'true',
  'false',
  'test',
  '[',
  'cat',
  'ls',
  'set',
  'export',
  'grep',
  'head',
  'tail',
  'wc',
  'sort',
  'uniq',
  'cut',
  'sed',
  'awk',
  'tr',
  'date',
  'sleep',
  'jq',
  'curl',
  'wget',
  'docker',
  'ssh',
  'scp',
  'git',
  'node',
]);

/** Workaround classes of a shell command (several per command), its vibem segments and programs. */
export function classifyCommand(cmd: string): { classes: string[]; vibemCalls: string[]; progs: string[] } {
  const classes = new Set<string>();
  const segs = shellSegments(cmd);
  const progs = segs.map((s) => shellProgram(s).prog);
  const vibemCalls = segs.filter((s) => shellProgram(s).prog === 'vibem');
  if (/\b(for|while|until)\b[\s\S]*\bsleep\b/.test(cmd)) classes.add('poll-loop');
  else if (progs.includes('sleep')) classes.add('sleep');
  if (progs.some((p) => /^python[0-9.]*$/.test(p))) classes.add('python');
  if (progs.includes('node') && /\bnode\s+(-e|--eval|-p)\b/.test(cmd)) classes.add('node-eval');
  if (progs.includes('jq') || /import json|json\.load|JSON\.parse/.test(cmd)) classes.add('json-parse');
  if (progs.includes('curl') || progs.includes('wget')) classes.add('http');
  if (progs.includes('docker')) classes.add('docker');
  if (progs.includes('ssh') || progs.includes('scp')) classes.add('ssh');
  if (
    /vibem\s+(provision|node)\s+exec\b/.test(cmd) &&
    (cmd.length > 160 || /vibem\s+\S+\s+exec[\s\S]*(&&|;|\n|\|)/.test(cmd))
  )
    classes.add('exec-script');
  if (/\/tmp\/claude-|\/tmp\/[A-Za-z0-9_.-]+\.jsonl\b/.test(cmd)) classes.add('tmp-files');
  if (vibemCalls.length && /\b(grep|awk|sed|head|tail|cut|wc)\b/.test(cmd) && /vibem[^|]*\|/.test(cmd))
    classes.add('vibem-text-filter');
  // `vibem … > file` (not `2>&1`, `2>/dev/null`, `>&2`).
  if (/vibem\s[^|;&\n]*?(?<![0-9&])>\s*(?!&|\/dev\/null)[^\s&]/.test(cmd)) classes.add('vibem-to-file');
  if (/\bvibem\s+run\s+(log|transcript)\b/.test(cmd)) classes.add('transcript');
  if (progs.includes('git') && !vibemCalls.length) classes.add('git');
  if (progs.some((p) => p && !PLAIN_PROGS.has(p) && !/^python/.test(p))) classes.add('other-tools');
  if (!vibemCalls.length && !classes.size) classes.add('plain-shell');
  return { classes: [...classes], vibemCalls, progs };
}

// `vibem: …` = a usage error, `error: …` = the API refused. A bare `usage:` line is `--help` output, not an error.
const CLI_ERROR =
  /(missing or unknown subcommand|unknown (option|command|flag|subcommand)|^error: .*|^vibem: .*|Unknown argument|is not a valid|invalid value)/im;
/** `vibem <group> --help` / `vibem <group>` answered by "missing or unknown subcommand" (older CLIs). */
const GROUP_HELP = /(^|[;&|(]\s*|\n\s*)vibem\s+[a-z-]+(\s+(--help|-h))?\s*($|[;&|)\n]|2>)/m;
const GUESS_ERROR =
  /(missing or unknown subcommand|unknown (option|command|flag|subcommand)|Unknown argument|unexpected argument)/i;

/** The first error line of a vibem call's output, or null. */
export function vibemCallError(call: ToolCall): { line: string; guessed: boolean; groupHelp: boolean } | null {
  if (!call.result) return null;
  const text = call.result.text;
  const m = CLI_ERROR.exec(text);
  if (!m && !call.result.isError) return null;
  const line = (m ? text.slice(m.index).split('\n')[0] : text.split('\n').find((l) => l.trim())) ?? '';
  const groupHelp = /missing or unknown subcommand/.test(text) && GROUP_HELP.test(String(call.input.command ?? ''));
  return { line: cutLine(redactLoose(line), 200), guessed: GUESS_ERROR.test(text) && !groupHelp, groupHelp };
}

// ---------------------------------------------------------------------------------------------------------------
// Scan

export interface RunScan {
  id: string;
  provider: ParsedRun['provider'];
  turns: number;
  calls: number;
  subagent_calls: number;
  bash: number;
  /** Bash calls with at least one `vibem` call. */
  bash_vibem: number;
  /** Tool calls by name, most first. */
  tools: Record<string, number>;
  /** vibem calls by `<group> <sub>`. */
  vibem: Record<string, number>;
  mcp: Record<string, number>;
  skills: Record<string, number>;
  /** Shell commands by workaround class (`plain-shell` = no vibem, nothing special). */
  classes: Record<string, number>;
  /** Commands with a workaround class (redacted, cut to 240 characters). */
  workarounds: { classes: string[]; command: string }[];
  /** Failed vibem calls: `guessed` = an unknown command/option, `forbidden` = the API refused the scope. */
  errors: { command: string; error: string; guessed: boolean; group_help: boolean; forbidden: boolean; path: string }[];
  /** The same vibem group called again within 3 commands after an error. */
  retries: number;
  /** Claude init line: permission mode, model, CLI version, MCP servers, skills. */
  session: {
    permission_mode: string | null;
    model: string | null;
    cli_version: string | null;
    mcp_servers: string[];
    skills: string[];
  } | null;
}

const inc = (m: Map<string, number>, k: string, n = 1) => m.set(k, (m.get(k) ?? 0) + n);
const sorted = (m: Map<string, number>) => Object.fromEntries([...m].sort((a, b) => b[1] - a[1]));

/** Scans one run's raw lines: counts, workaround commands, vibem errors and retries. */
export function scanTranscript(id: string, lines: readonly string[]): RunScan {
  const { provider, init, calls, resultEvents } = parseTranscript(lines);
  const tools = new Map<string, number>();
  const vibem = new Map<string, number>();
  const classes = new Map<string, number>();
  const mcp = new Map<string, number>();
  const skills = new Map<string, number>();
  const workarounds: RunScan['workarounds'] = [];
  const errors: RunScan['errors'] = [];
  let retries = 0;
  let bash = 0;
  let bashVibem = 0;
  let lastFailed: string | null = null;
  let sinceFail = 0;
  for (const call of calls) {
    inc(tools, call.name);
    if (call.name.startsWith('mcp__')) inc(mcp, call.name);
    if (call.name === 'Skill') inc(skills, String(call.input.skill ?? call.input.name ?? '?'));
    if (call.name === 'Read' && /\/tmp\/claude-/.test(String(call.input.file_path ?? ''))) {
      inc(classes, 'tmp-files');
      workarounds.push({ classes: ['tmp-files'], command: `Read ${cutLine(String(call.input.file_path), 160)}` });
    }
    if (call.name !== 'Bash') continue;
    bash++;
    const cmd = String(call.input.command ?? '');
    const c = classifyCommand(cmd);
    if (c.vibemCalls.length) bashVibem++;
    const paths = c.vibemCalls.map((s) => vibemPath(shellProgram(s).rest));
    for (const p of paths) inc(vibem, p);
    for (const k of c.classes) inc(classes, k);
    if (c.classes.some((k) => k !== 'plain-shell' && k !== 'git')) {
      workarounds.push({ classes: c.classes, command: cutLine(redactLoose(cmd)) });
    }
    const err = c.vibemCalls.length ? vibemCallError(call) : null;
    if (err) {
      errors.push({
        command: cutLine(redactLoose(cmd), 200),
        error: err.line,
        guessed: err.guessed,
        group_help: err.groupHelp,
        forbidden: /forbidden/.test(err.line),
        path: paths[0] ?? '(none)',
      });
      lastFailed = paths[0] ?? null;
      sinceFail = 0;
    } else if (lastFailed) {
      sinceFail++;
      const group = lastFailed.split(' ')[0];
      if (paths.some((p) => p.split(' ')[0] === group)) {
        retries++;
        lastFailed = null;
      } else if (sinceFail >= 3) lastFailed = null;
    }
  }
  const servers = Array.isArray(init?.mcp_servers) ? init.mcp_servers.map(obj) : [];
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  return {
    id,
    provider,
    turns: resultEvents,
    calls: calls.length,
    subagent_calls: calls.filter((c) => c.sub).length,
    bash,
    bash_vibem: bashVibem,
    tools: sorted(tools),
    vibem: sorted(vibem),
    mcp: sorted(mcp),
    skills: sorted(skills),
    classes: sorted(classes),
    workarounds,
    errors,
    retries,
    session: init
      ? {
          permission_mode: str(init.permissionMode),
          model: str(init.model),
          cli_version: str(init.claude_code_version),
          mcp_servers: servers.map((s) => {
            const status = str(s?.status);
            return `${String(s?.name)}${status && status !== 'connected' ? ` (${status})` : ''}`;
          }),
          skills: Array.isArray(init.skills) ? init.skills.map(String) : [],
        }
      : null,
  };
}

const top = (r: Record<string, number>, n: number, skip: readonly string[] = []) =>
  Object.entries(r)
    .filter(([k]) => !skip.includes(k))
    .slice(0, n)
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');

/** Compact text of one scan (`vibem run scan`). */
export function runScanLines(s: RunScan, label = s.id): string[] {
  const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);
  const out = [
    `${label}  ${s.provider}  ${s.calls} tool calls (Bash ${s.bash}, with vibem ${s.bash_vibem}; MCP ${sum(s.mcp)}; ` +
      `Skill ${sum(s.skills)})  vibem errors ${s.errors.length} (guessed ${s.errors.filter((e) => e.guessed).length})` +
      `  retries ${s.retries}`,
  ];
  if (s.calls) out.push(`  tools: ${top(s.tools, 8)}`);
  const cls = top(s.classes, 10, ['plain-shell']);
  if (cls) out.push(`  shell workarounds: ${cls}`);
  if (Object.keys(s.vibem).length) out.push(`  vibem: ${top(s.vibem, 8)}`);
  if (Object.keys(s.mcp).length) out.push(`  mcp: ${top(s.mcp, 6)}`);
  if (Object.keys(s.skills).length) out.push(`  skills: ${top(s.skills, 6)}`);
  for (const e of s.errors.slice(0, 5)) out.push(`  error: ${e.error}  ← ${cutLine(e.command, 120)}`);
  if (s.errors.length > 5) out.push(`  … ${s.errors.length - 5} more errors (--json)`);
  return out;
}

/** Totals over several scans (`vibem run scan` with more than one run). */
export function scanTotalsLines(scans: readonly RunScan[]): string[] {
  const add = (into: Map<string, number>, r: Record<string, number>) => {
    for (const [k, v] of Object.entries(r)) inc(into, k, v);
  };
  const tools = new Map<string, number>();
  const classes = new Map<string, number>();
  const vibem = new Map<string, number>();
  const errorLines = new Map<string, number>();
  let calls = 0;
  let errors = 0;
  let retries = 0;
  for (const s of scans) {
    calls += s.calls;
    errors += s.errors.length;
    retries += s.retries;
    add(tools, s.tools);
    add(classes, s.classes);
    add(vibem, s.vibem);
    for (const e of s.errors) inc(errorLines, e.error.replace(/\b[0-9A-Z]{20,}\b/g, '<id>'));
  }
  const out = [
    `total: ${scans.length} runs, ${calls} tool calls, ${errors} vibem errors, ${retries} retries`,
    `  tools: ${top(sorted(tools), 10)}`,
  ];
  const cls = top(sorted(classes), 12, ['plain-shell']);
  if (cls) out.push(`  shell workarounds: ${cls}`);
  if (vibem.size) out.push(`  vibem: ${top(sorted(vibem), 10)}`);
  for (const [line, n] of [...errorLines].sort((a, b) => b[1] - a[1]).slice(0, 10)) out.push(`  ${n}× ${line}`);
  return out;
}
