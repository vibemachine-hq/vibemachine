#!/usr/bin/env node
// Controller/chat transcript scan (research task VM-801).
//
// Reads raw provider transcripts (Claude stream-json, Codex `exec --json`) of controller and chat runs and reports,
// per run and in total: the session's permission mode, tools, MCP servers and skills (Claude `system/init` line), tool
// calls by name, MCP and Skill calls, every shell command that is not a plain `vibem …` call (grouped into workaround
// classes: python, http, polling, JSON parsing, provision-exec scripts, Docker, temp files, …), CLI errors of `vibem`
// calls (unknown subcommands/options, API errors) and retries after an error.
//
// Usage:
//   node controller-scan.mjs --live [--modes controller,chat] [--project <slug>] [--since <iso>] [--limit <n>]
//                                   [--save <dir>] [--json <file>] [--md <file>]
//       Lists the runs with `vibem run ls` and reads each with `vibem run log <id> --raw --json`. Needs a token that
//       may list runs and read transcripts: the owner or the global controller (`getRunTranscript` is O/C; run tokens
//       are refused). `--save` keeps the raw dumps (they may contain secrets the agent printed: keep them private).
//   node controller-scan.mjs [--json <file>] [--md <file>] <file|dir>...
//       Offline: each file is one run (`vibem run log <id> --raw --json` output, plain provider JSONL, or the CLI's
//       text output `#<seq> <line>`); a directory is read for *.json / *.jsonl files. The run id is the file name.
//
// Prints the Markdown report to stdout unless --md is given. Commands are shown redacted and cut to 240 chars.
// No dependencies; Node 22.

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';

// ---------------------------------------------------------------------------------------------------------------
// Parsing

/** Provider lines of one dump: `{items:[{line}]}` JSON, JSONL, or `#seq line` text. */
export function providerLines(text) {
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{') && !trimmed.includes('\n{"type"')) {
    try {
      const doc = JSON.parse(trimmed);
      if (Array.isArray(doc.items)) return doc.items.map((i) => i.line).filter((l) => typeof l === 'string');
    } catch {
      // not one JSON document: JSONL below
    }
  }
  return text
    .split('\n')
    .map((l) => l.replace(/^#\d+ /, ''))
    .filter((l) => l.startsWith('{'));
}

const SECRET_PATTERNS = [
  [/\bvibem_[A-Za-z0-9_-]{12,}/g, 'vibem_***'],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})/g, 'gh*_***'],
  [/\b(sk-[A-Za-z0-9_-]{20,})/g, 'sk-***'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1***'],
  [/((?:token|password|secret|key)["']?\s*[=:]\s*["']?)[^\s"'&]{8,}/gi, '$1***'],
  [/\b[A-Fa-f0-9]{40,}\b/g, '<hex>'],
  [/\b[A-Za-z0-9+/]{48,}={0,2}/g, '<b64>'],
];

/** Masks token-like values (the scan's output may be shared in a task handoff). */
export function redact(s) {
  let out = s;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

const cut = (s, n = 240) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/**
 * Normalises one run's provider lines into `{init, calls}`: `calls` = tool calls in order with
 * `{id, name, input, result?: {text, isError}}`. Claude: assistant `tool_use` + user `tool_result`. Codex:
 * `command_execution` items become `Bash` calls (exit code ≠ 0 = error), `mcp_tool_call` items `mcp__<server>__<tool>`.
 */
export function parseRun(lines) {
  const calls = [];
  const byId = new Map();
  let init = null;
  let provider = null;
  let resultEvents = 0;
  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'system' && ev.subtype === 'init') {
      provider = 'claude';
      // A resumed session writes a new init line on every turn: keep the first, count the rest.
      if (!init) init = ev;
      continue;
    }
    if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
      provider ??= 'claude';
      for (const c of ev.message.content) {
        if (c?.type !== 'tool_use') continue;
        const call = { id: c.id, name: c.name, input: c.input ?? {}, sub: ev.parent_tool_use_id != null };
        calls.push(call);
        byId.set(c.id, call);
      }
      continue;
    }
    if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
      for (const c of ev.message.content) {
        if (c?.type !== 'tool_result') continue;
        const call = byId.get(c.tool_use_id);
        if (!call) continue;
        const text = Array.isArray(c.content)
          ? c.content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n')
          : String(c.content ?? '');
        call.result = { text, isError: c.is_error === true };
      }
      continue;
    }
    if (ev.type === 'result') {
      resultEvents++;
      continue;
    }
    if ((ev.type === 'item.completed' || ev.type === 'item.started') && ev.item) {
      provider ??= 'codex';
      const it = ev.item;
      let call = byId.get(it.id);
      if (!call) {
        if (it.type === 'command_execution') {
          const cmd = String(it.command ?? '').replace(/^\/\S*bash -lc '([\s\S]*)'$/, '$1');
          call = { id: it.id, name: 'Bash', input: { command: cmd } };
        } else if (it.type === 'mcp_tool_call') {
          call = { id: it.id, name: `mcp__${it.server}__${it.tool}`, input: it.arguments ?? {} };
        } else if (it.type === 'web_search') {
          call = { id: it.id, name: 'WebSearch', input: { query: it.query } };
        } else if (it.type === 'file_change') {
          call = { id: it.id, name: 'Edit', input: {} };
        } else continue;
        calls.push(call);
        byId.set(it.id, call);
      }
      if (ev.type === 'item.completed') {
        if (it.type === 'command_execution') {
          call.result = { text: String(it.aggregated_output ?? ''), isError: it.exit_code !== 0 && it.exit_code != null };
        } else if (it.type === 'mcp_tool_call') {
          call.result = { text: JSON.stringify(it.result ?? it.error ?? ''), isError: it.status === 'failed' };
        }
      }
    }
  }
  return { provider: provider ?? 'unknown', init, calls, resultEvents };
}

// ---------------------------------------------------------------------------------------------------------------
// Classification

/** Splits a shell command into simple-command segments (`;`, `&&`, `||`, `|`, newlines; not inside quotes). */
export function segments(cmd) {
  const out = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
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

const SHELL_KEYWORDS = new Set(['for', 'while', 'until', 'do', 'done', 'then', 'fi', 'if', 'else', 'elif', 'in', '{', '}', '(', ')']);

/** The program of a segment (skips env assignments, `sudo`, `timeout <n>`, `cd …` handled as its own segment). */
export function program(seg) {
  const words = seg.replace(/^[({]\s*/, '').split(/\s+/);
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || w === 'sudo' || w === 'env' || w === 'exec' || w === 'command' || w === '!') {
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

/** `vibem <group> <sub>` of a vibem segment (first non-flag words), e.g. `task show`, `run log`. */
export function vibemPath(rest) {
  const words = [];
  for (const w of rest) {
    if (w.startsWith('-') || w.startsWith('"') || w.startsWith("'") || /^[0-9A-Z]{8,}$/.test(w) || /[=/<>$]/.test(w)) break;
    words.push(w);
    if (words.length === 2) break;
  }
  return words.join(' ') || '(none)';
}

/** Workaround classes of a shell command (a command may have several). */
export function classify(cmd) {
  const classes = new Set();
  const segs = segments(cmd);
  const progs = segs.map((s) => program(s).prog);
  const vibemCalls = segs.filter((s) => program(s).prog === 'vibem');
  if (/\b(for|while|until)\b[\s\S]*\bsleep\b/.test(cmd)) classes.add('poll-loop');
  else if (progs.includes('sleep')) classes.add('sleep');
  if (progs.some((p) => /^python[0-9.]*$/.test(p))) classes.add('python');
  if (progs.includes('node') && /\bnode\s+(-e|--eval|-p)\b/.test(cmd)) classes.add('node-eval');
  if (progs.includes('jq') || /import json|json\.load|JSON\.parse/.test(cmd)) classes.add('json-parse');
  if (progs.includes('curl') || progs.includes('wget')) classes.add('http');
  if (progs.includes('docker')) classes.add('docker');
  if (progs.includes('ssh') || progs.includes('scp')) classes.add('ssh');
  if (/vibem\s+(provision|node)\s+exec\b/.test(cmd) && (cmd.length > 160 || /vibem\s+\S+\s+exec[\s\S]*(&&|;|\n|\|)/.test(cmd)))
    classes.add('exec-script');
  if (/\/tmp\/claude-|\/tmp\/[A-Za-z0-9_.-]+\.jsonl\b/.test(cmd)) classes.add('tmp-files');
  if (vibemCalls.length && /\b(grep|awk|sed|head|tail|cut|wc)\b/.test(cmd) && /vibem[^|]*\|/.test(cmd)) classes.add('vibem-text-filter');
  // `vibem … > file` (not `2>&1`, `2>/dev/null`, `>&2`).
  if (/vibem\s[^|;&\n]*?(?<![0-9&])>\s*(?!&|\/dev\/null)[^\s&]/.test(cmd)) classes.add('vibem-to-file');
  if (/\bvibem\s+run\s+(log|transcript)\b/.test(cmd)) classes.add('transcript');
  if (progs.includes('git') && !vibemCalls.length) classes.add('git');
  const other = progs.filter(
    (p) =>
      p &&
      !['vibem', 'cd', 'echo', 'printf', 'true', 'false', 'test', '[', 'cat', 'ls', 'set', 'export', 'grep', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'sed', 'awk', 'tr', 'date', 'sleep', 'jq'].includes(p) &&
      !/^python/.test(p) &&
      !['curl', 'wget', 'docker', 'ssh', 'scp', 'git', 'node'].includes(p),
  );
  if (other.length) classes.add('other-tools');
  if (!vibemCalls.length && !classes.size) classes.add('plain-shell');
  return { classes: [...classes], vibemCalls, progs };
}

// `vibem: …` = a usage error (followed by a `usage:` line), `error: …` = the API refused. A bare `usage:` line is
// `--help` output, not an error.
const CLI_ERROR = /(missing or unknown subcommand|unknown (option|command|flag|subcommand)|^error: .*|^vibem: .*|Unknown argument|is not a valid|invalid value)/im;
/** `vibem <group> --help` / `vibem <group>`: the CLI has no group help and answers "missing or unknown subcommand". */
const GROUP_HELP = /(^|[;&|(]\s*|\n\s*)vibem\s+[a-z-]+(\s+(--help|-h))?\s*($|[;&|)\n]|2>)/m;
const GUESS_ERROR = /(missing or unknown subcommand|unknown (option|command|flag|subcommand)|Unknown argument|unexpected argument)/i;

/** The first error line of a vibem call's output, or null. */
export function cliError(call) {
  if (!call.result) return null;
  const text = call.result.text;
  const m = CLI_ERROR.exec(text);
  if (!m && !call.result.isError) return null;
  const line = (m ? text.slice(m.index).split('\n')[0] : text.split('\n').find((l) => l.trim())) ?? '';
  const groupHelp = /missing or unknown subcommand/.test(text) && GROUP_HELP.test(String(call.input?.command ?? ''));
  return { line: cut(redact(line), 200), guessed: GUESS_ERROR.test(text) && !groupHelp, groupHelp };
}

// ---------------------------------------------------------------------------------------------------------------
// Report

const inc = (m, k, n = 1) => m.set(k, (m.get(k) ?? 0) + n);

/** Scans one run: counts, workaround commands, CLI errors and retries. */
export function scanRun(id, lines, meta = {}) {
  const { provider, init, calls, resultEvents } = parseRun(lines);
  const tools = new Map();
  const vibem = new Map();
  const classes = new Map();
  const mcp = new Map();
  const skills = new Map();
  const workarounds = [];
  const errors = [];
  let retries = 0;
  let bash = 0;
  let bashVibem = 0;
  let lastFailedPath = null;
  let sinceFail = 0;
  for (const call of calls) {
    inc(tools, call.name);
    if (call.name.startsWith('mcp__')) inc(mcp, call.name);
    if (call.name === 'Skill') inc(skills, String(call.input?.skill ?? call.input?.name ?? '?'));
    if (call.name === 'Read' && /\/tmp\/claude-/.test(String(call.input?.file_path ?? ''))) {
      inc(classes, 'tmp-files');
      workarounds.push({ classes: ['tmp-files'], command: `Read ${cut(String(call.input.file_path), 160)}` });
    }
    if (call.name !== 'Bash') continue;
    bash++;
    const cmd = String(call.input?.command ?? '');
    const c = classify(cmd);
    if (c.vibemCalls.length) bashVibem++;
    const paths = c.vibemCalls.map((s) => vibemPath(program(s).rest));
    for (const p of paths) inc(vibem, p);
    const wk = c.classes.filter((k) => k !== 'plain-shell' || true);
    for (const k of wk) inc(classes, k);
    if (wk.length) workarounds.push({ classes: wk, command: cut(redact(cmd)) });
    const err = c.vibemCalls.length ? cliError(call) : null;
    if (err) {
      errors.push({
        command: cut(redact(cmd), 200),
        error: err.line,
        guessed: err.guessed,
        groupHelp: err.groupHelp,
        forbidden: /forbidden/.test(err.line),
        path: paths[0],
      });
      lastFailedPath = paths[0];
      sinceFail = 0;
    } else if (lastFailedPath) {
      sinceFail++;
      if (paths.some((p) => p.split(' ')[0] === lastFailedPath.split(' ')[0])) {
        retries++;
        lastFailedPath = null;
      } else if (sinceFail >= 3) lastFailedPath = null;
    }
  }
  const mcpServers = init?.mcp_servers?.map((s) => `${s.name}${s.status && s.status !== 'connected' ? ` (${s.status})` : ''}`) ?? [];
  const mcpTools = (init?.tools ?? []).filter((t) => t.startsWith('mcp__'));
  return {
    id,
    ...meta,
    provider,
    turns: resultEvents,
    init: init
      ? {
          permissionMode: init.permissionMode ?? null,
          model: init.model ?? null,
          cliVersion: init.claude_code_version ?? null,
          tools: (init.tools ?? []).filter((t) => !t.startsWith('mcp__')),
          mcpServers,
          mcpTools,
          skills: init.skills ?? [],
          slashCommands: init.slash_commands ?? [],
          plugins: (init.plugins ?? []).map((p) => p.name),
        }
      : null,
    calls: calls.length,
    subagentCalls: calls.filter((c) => c.sub).length,
    bash,
    bashVibem,
    tools: Object.fromEntries([...tools].sort((a, b) => b[1] - a[1])),
    vibem: Object.fromEntries([...vibem].sort((a, b) => b[1] - a[1])),
    mcp: Object.fromEntries(mcp),
    skills: Object.fromEntries(skills),
    classes: Object.fromEntries([...classes].sort((a, b) => b[1] - a[1])),
    workarounds: workarounds.filter((w) => !(w.classes.length === 1 && ['plain-shell', 'git'].includes(w.classes[0]))),
    errors,
    retries,
  };
}

const md = (s) => String(s).replace(/\|/g, '\\|').replace(/`/g, "'");

export function markdown(runs) {
  const out = [];
  const tot = { calls: 0, bash: 0, bashVibem: 0, mcp: 0, skill: 0, errors: 0, guessed: 0, groupHelp: 0, forbidden: 0, retries: 0 };
  const classes = new Map();
  const vibem = new Map();
  const errorLines = new Map();
  for (const r of runs) {
    tot.calls += r.calls;
    tot.bash += r.bash;
    tot.bashVibem += r.bashVibem;
    tot.mcp += Object.values(r.mcp).reduce((a, b) => a + b, 0);
    tot.skill += Object.values(r.skills).reduce((a, b) => a + b, 0);
    tot.errors += r.errors.length;
    tot.guessed += r.errors.filter((e) => e.guessed).length;
    tot.groupHelp += r.errors.filter((e) => e.groupHelp).length;
    tot.forbidden += r.errors.filter((e) => e.forbidden).length;
    tot.retries += r.retries;
    for (const [k, v] of Object.entries(r.classes)) inc(classes, k, v);
    for (const [k, v] of Object.entries(r.vibem)) inc(vibem, k, v);
    for (const e of r.errors) {
      const key = e.error.replace(/\b[0-9A-Z]{20,}\b/g, '<id>');
      const cur = errorLines.get(key) ?? { n: 0, runs: new Set(), example: e.command };
      cur.n++;
      cur.runs.add(r.id);
      errorLines.set(key, cur);
    }
  }
  out.push('# Controller/chat transcript scan', '');
  out.push(`Runs: ${runs.length} · tool calls: ${tot.calls} · Bash: ${tot.bash} (with vibem: ${tot.bashVibem}) · MCP calls: ${tot.mcp} · Skill calls: ${tot.skill} · vibem errors: ${tot.errors} (guessed commands/options: ${tot.guessed}, group help asked: ${tot.groupHelp}, forbidden: ${tot.forbidden}) · retries after an error: ${tot.retries}`, '');
  out.push('## Per run', '');
  out.push('| run | mode | project | lines | calls | Bash (vibem) | MCP | Skill | top tools | workaround classes | errors (guessed) | retries |');
  out.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of runs) {
    const top = Object.entries(r.tools).slice(0, 4).map(([k, v]) => `${k} ${v}`).join(', ');
    const cls = Object.entries(r.classes).filter(([k]) => k !== 'plain-shell').map(([k, v]) => `${k} ${v}`).join(', ');
    const nMcp = Object.values(r.mcp).reduce((a, b) => a + b, 0);
    const nSkill = Object.values(r.skills).reduce((a, b) => a + b, 0);
    out.push(`| ${r.id} | ${r.mode ?? ''} | ${r.project ?? ''} | ${r.lines} | ${r.calls} | ${r.bash} (${r.bashVibem}) | ${nMcp} | ${nSkill} | ${md(top)} | ${md(cls)} | ${r.errors.length} (${r.errors.filter((e) => e.guessed).length}) | ${r.retries} |`);
  }
  out.push('', '## Sessions (Claude init line)', '');
  out.push('| run | permission mode | model / CLI | tools | MCP servers | MCP tools | skills |');
  out.push('|---|---|---|---|---|---|---|');
  for (const r of runs) {
    if (!r.init) {
      out.push(`| ${r.id} | (no init line: ${r.provider}) | | | | | |`);
      continue;
    }
    const i = r.init;
    out.push(`| ${r.id} | ${i.permissionMode} | ${i.model} / ${i.cliVersion} | ${i.tools.length}: ${md(i.tools.join(' '))} | ${md(i.mcpServers.join(', ') || '—')} | ${i.mcpTools.length}: ${md(i.mcpTools.map((t) => t.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '')).join(' '))} | ${md(i.skills.join(' ') || '—')} |`);
  }
  out.push('', '## Totals', '', '| workaround class | commands |', '|---|---|');
  for (const [k, v] of [...classes].sort((a, b) => b[1] - a[1])) out.push(`| ${k} | ${v} |`);
  out.push('', '| vibem command | calls |', '|---|---|');
  for (const [k, v] of [...vibem].sort((a, b) => b[1] - a[1])) out.push(`| ${md(k)} | ${v} |`);
  out.push('', '## vibem errors (grouped)', '', '| error | n | runs | example |', '|---|---|---|---|');
  for (const [k, v] of [...errorLines].sort((a, b) => b[1].n - a[1].n))
    out.push(`| ${md(k)} | ${v.n} | ${[...v.runs].join(' ')} | \`${md(v.example)}\` |`);
  out.push('', '## Workaround commands', '');
  for (const r of runs) {
    const ws = r.workarounds.filter((w) => !w.classes.every((c) => ['plain-shell', 'git', 'vibem-text-filter'].includes(c)));
    if (!ws.length) continue;
    out.push(`### ${r.id}`, '');
    for (const w of ws) out.push(`- [${w.classes.join(', ')}] \`${md(w.command)}\``);
    out.push('');
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// CLI

function vibemJson(args) {
  const out = execFileSync('vibem', [...args, '--json'], { encoding: 'utf8', maxBuffer: 1 << 30 });
  return JSON.parse(out);
}

function parseArgs(argv) {
  const opts = { files: [], modes: 'controller,chat' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--live') opts.live = true;
    else if (['--modes', '--project', '--since', '--limit', '--save', '--json', '--md'].includes(a)) opts[a.slice(2)] = argv[++i];
    else if (a === '-h' || a === '--help') opts.help = true;
    else opts.files.push(a);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || (!opts.live && !opts.files.length)) {
    process.stdout.write(readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).slice(0, 22).map((l) => l.slice(3)).join('\n') + '\n');
    return;
  }
  const runs = [];
  if (opts.live) {
    const list = [];
    for (const mode of opts.modes.split(',')) {
      const args = ['run', 'ls', '--mode', mode, '--all'];
      if (opts.project) args.push('--project', opts.project);
      if (opts.since) args.push('--since', opts.since);
      const res = vibemJson(args);
      list.push(...(Array.isArray(res) ? res : (res.items ?? [])));
    }
    const limited = opts.limit ? list.slice(0, Number(opts.limit)) : list;
    if (opts.save) mkdirSync(opts.save, { recursive: true });
    for (const run of limited) {
      let doc;
      try {
        doc = vibemJson(['run', 'log', run.id, '--raw']);
      } catch (e) {
        process.stderr.write(`skip ${run.id}: ${String(e.message).split('\n')[0]}\n`);
        continue;
      }
      const lines = doc.items.map((i) => i.line);
      if (opts.save) writeFileSync(join(opts.save, `${run.id}.jsonl`), lines.join('\n') + '\n', { mode: 0o600 });
      runs.push(scanRun(run.id, lines, { mode: run.mode, project: run.project_slug ?? run.project_id ?? 'global', status: run.status, created: run.created_at, lines: lines.length, bytes: lines.reduce((a, l) => a + l.length + 1, 0) }));
    }
  } else {
    const files = opts.files.flatMap((f) =>
      statSync(f).isDirectory()
        ? readdirSync(f).filter((n) => /\.jsonl?$/.test(n)).map((n) => join(f, n))
        : [f],
    );
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      const lines = providerLines(text);
      runs.push(scanRun(basename(f).replace(/\.jsonl?$/, ''), lines, { lines: lines.length, bytes: text.length }));
    }
  }
  const report = markdown(runs);
  if (opts.json) writeFileSync(opts.json, JSON.stringify(runs, null, 2) + '\n');
  if (opts.md) writeFileSync(opts.md, report + '\n');
  else process.stdout.write(report + '\n');
}

if (import.meta.url === `file://${process.argv[1]}`) main();
