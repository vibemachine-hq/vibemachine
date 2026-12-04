#!/usr/bin/env node
/**
 * Live check of the design tools a headless run could get (task VM-537, the owner's answer to VM-524: "verify first").
 * The owner runs it once on a node, by hand — it needs one interactive claude.ai sign-in and spends provider limits,
 * so it is never part of the gate or of a run. Budget (owner-approved): at most 3 small Claude sessions (haiku, low
 * effort, few turns) and 1 Codex call.
 *
 *   node scripts/design-tools-check.mjs [--artifact <claude.ai artifact URL>] [--codex-home <dir>] [--out <dir>]
 *
 * 1. Sign-in: `claude` starts interactively in a fresh, private `CLAUDE_CONFIG_DIR`; type `/login`, sign in, `/exit`.
 * 2. Claude session A (that login + `CLAUDE_CODE_ARTIFACT=1`, no injected token): the init event's tool list, then one
 *    tiny artifact publish.
 * 3. Claude session B (same, only with `--artifact`): one read of the given artifact.
 * 4. Claude session C (only when `CLAUDE_CODE_OAUTH_TOKEN` is set, e.g. a vault setup token, and an empty config dir):
 *    the tool list and the answer with an injected token + `CLAUDE_CODE_ARTIFACT=1`.
 * 5. Codex (only with `--codex-home`): one `image_gen` request; the event types and where the image landed. The
 *    Codex login's refresh token rotates: no run may use that account while the check runs.
 *
 * The report (`report.md`, `report.json`) goes to `--out` (default `/var/tmp/vibem-design-check-<time>`) with tokens
 * and e-mail addresses redacted; the raw transcripts beside it are private (never commit them). The fresh login is
 * deleted at the end (`--keep-login` keeps it). Test hooks: `VIBEM_DESIGN_CHECK_CLAUDE` / `_CODEX` replace the CLIs,
 * `--skip-login --config-dir <dir>` uses a prepared config dir.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

export const BUDGET = { claude: 3, codex: 1 };
export const ARTIFACT_TOOLS = ['Artifact', 'ArtifactData', 'ArtifactComments', 'ArtifactCheck'];
const MAX_TURNS = 4;
const TIMEOUT_MS = 5 * 60_000;

export const PROMPTS = {
  publish:
    // Artifact publishes a local file (VM-558: forbidding every other tool made the publish fail with "File not found").
    'This is a tool availability check. If you have an Artifact tool: write a file check.html whose whole content ' +
    'is the word hello with the Write tool, publish it with the Artifact tool titled "vibem design tools check", ' +
    'then reply with its URL only. If you have no Artifact tool, reply NO_ARTIFACT_TOOL and nothing else. ' +
    'Use no tool other than Write and Artifact.',
  read: (ref) =>
    `This is a tool availability check. With the Artifact tool's read action, read the artifact ${ref} and reply ` +
    'with its title and its first 200 characters. If you have no Artifact tool, reply NO_ARTIFACT_TOOL. Use no other tool.',
  codex:
    'This is a tool availability check. Generate one 256x256 px flat test icon (a green circle on white) with your ' +
    'built-in image generation tool, then reply with the path of the saved file only. Do not write any code.',
};

/** Tokens, keys and e-mail addresses out of anything that goes into the report. */
export function redact(text) {
  return String(text)
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-…')
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}/g, '…key…')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '…jwt…')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '…@…');
}

const parseLines = (text) =>
  String(text)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });

const clip = (s, n = 400) => {
  const t = redact(typeof s === 'string' ? s : JSON.stringify(s ?? ''));
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** What one Claude stream-json session showed: init tools, the tools it called and what they answered, the result. */
export function summarizeClaude(stdout) {
  const events = parseLines(stdout);
  const init = events.find((e) => e.type === 'system' && e.subtype === 'init');
  const tools = Array.isArray(init?.tools) ? init.tools : null;
  const calls = [];
  const byId = new Map();
  for (const e of events) {
    const content = Array.isArray(e.message?.content) ? e.message.content : [];
    for (const c of content) {
      if (e.type === 'assistant' && c.type === 'tool_use') {
        const call = { tool: c.name, input: clip(c.input, 200), error: null, result: null };
        calls.push(call);
        byId.set(c.id, call);
      }
      if (e.type === 'user' && c.type === 'tool_result') {
        const call = byId.get(c.tool_use_id);
        if (!call) continue;
        const text = Array.isArray(c.content) ? c.content.map((x) => x.text ?? '').join(' ') : c.content;
        if (c.is_error) call.error = clip(text);
        else call.result = clip(text);
      }
    }
  }
  const result = [...events].reverse().find((e) => e.type === 'result');
  return {
    version: init?.claude_code_version ?? null,
    api_key_source: init?.apiKeySource ?? null,
    tools_listed: tools !== null,
    artifact_tools: tools ? ARTIFACT_TOOLS.filter((t) => tools.includes(t)) : [],
    design_sync: tools ? tools.includes('DesignSync') : false,
    calls,
    result: result ? clip(result.result ?? result.subtype ?? '', 600) : null,
    is_error: result ? Boolean(result.is_error) : null,
    usage: result?.usage
      ? { input_tokens: result.usage.input_tokens ?? null, output_tokens: result.usage.output_tokens ?? null }
      : null,
    cost_usd: typeof result?.total_cost_usd === 'number' ? result.total_cost_usd : null,
  };
}

/** What the Codex call showed: item types, image items (their keys, not their payload), files it left. */
export function summarizeCodex(stdout, newFiles) {
  const events = parseLines(stdout);
  const itemTypes = new Set();
  const imageItems = [];
  let message = null;
  let usage = null;
  for (const e of events) {
    const item = e.item;
    if (item?.type) itemTypes.add(item.type);
    if (item && /image/i.test(item.type ?? ''))
      imageItems.push({ event: e.type, type: item.type, keys: Object.keys(item).sort() });
    if (item?.type === 'agent_message' && typeof item.text === 'string') message = clip(item.text);
    if (e.type === 'turn.completed' && e.usage) usage = e.usage;
    if (e.type === 'error' || e.type === 'turn.failed') message = clip(e.message ?? e.error?.message ?? e);
  }
  return {
    event_types: [...new Set(events.map((e) => e.type))],
    item_types: [...itemTypes],
    image_items: imageItems,
    message,
    usage,
    files: newFiles,
  };
}

/** The answer to the owner's question, from the sessions' findings. */
export function verdict(r) {
  const lines = [];
  const a = r.claude.login_publish;
  if (a) {
    const listed = a.artifact_tools.length > 0;
    const published = a.calls.some((c) => ARTIFACT_TOOLS.includes(c.tool) && !c.error);
    lines.push(
      listed
        ? `Full claude.ai login + CLAUDE_CODE_ARTIFACT=1: Artifact tools listed (${a.artifact_tools.join(', ')}); publish ${published ? 'worked' : 'failed'}.`
        : 'Full claude.ai login + CLAUDE_CODE_ARTIFACT=1: no Artifact tools listed.',
    );
  }
  const b = r.claude.login_read;
  if (b) {
    const read = b.calls.some((c) => c.tool === 'Artifact' && !c.error);
    lines.push(`Reading the given artifact: ${read ? 'worked' : 'did not work'}.`);
  }
  const c = r.claude.env_token;
  if (c) {
    const usable = c.calls.some((x) => ARTIFACT_TOOLS.includes(x.tool) && !x.error);
    lines.push(
      `Injected token (CLAUDE_CODE_OAUTH_TOKEN) + CLAUDE_CODE_ARTIFACT=1: ${c.artifact_tools.length ? `tools listed, ${usable ? 'usable' : 'refused'}` : 'no Artifact tools listed'}.`,
    );
  }
  if (r.codex) {
    const made = r.codex.files.length > 0 || r.codex.image_items.length > 0;
    lines.push(
      `Codex image_gen: ${made ? `image produced (${r.codex.files.map((f) => f.path).join(', ') || 'no file found'})` : 'no image'}.`,
    );
  }
  return lines;
}

function run(cmd, args, { env, cwd, input }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), TIMEOUT_MS);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input ?? '');
  });
}

/** Files under `dir` (relative path → size), for a before/after diff. */
function listFiles(dir) {
  const out = new Map();
  if (!existsSync(dir)) return out;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.set(relative(dir, p), statSync(p).size);
    }
  };
  walk(dir);
  return out;
}

function parseArgs(argv) {
  const o = { artifact: null, codexHome: null, out: null, configDir: null, skipLogin: false, keepLogin: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (!v) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--artifact') o.artifact = val();
    else if (a === '--codex-home') o.codexHome = val();
    else if (a === '--out') o.out = val();
    else if (a === '--config-dir') o.configDir = val();
    else if (a === '--skip-login') o.skipLogin = true;
    else if (a === '--keep-login') o.keepLogin = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (o.skipLogin && !o.configDir) throw new Error('--skip-login needs --config-dir');
  return o;
}

export async function main(argv = process.argv.slice(2), env = process.env, log = console.log) {
  const o = parseArgs(argv);
  const claude = env.VIBEM_DESIGN_CHECK_CLAUDE || 'claude';
  const codex = env.VIBEM_DESIGN_CHECK_CODEX || 'codex';
  const out = o.out ?? `/var/tmp/vibem-design-check-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(tmpdir(), 'vibem-design-check-'));
  const configDir = o.configDir ?? join(work, 'claude-login');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  chmodSync(configDir, 0o700);
  const spent = { claude: 0, codex: 0 };
  const report = { at: new Date().toISOString(), budget: BUDGET, spent, claude: {}, codex: null, notes: [] };

  // Environments: the login sessions must not see an injected token (it would take precedence).
  const { CLAUDE_CODE_OAUTH_TOKEN: injected, ANTHROPIC_API_KEY: _key, ...base } = env;
  const loginEnv = { ...base, CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_ARTIFACT: '1' };
  const claudeArgs = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    'haiku',
    '--effort',
    'low',
    '--max-turns',
    String(MAX_TURNS),
    '--permission-mode',
    'bypassPermissions',
    '--strict-mcp-config',
  ];
  const session = async (name, prompt, sessionEnv) => {
    if (spent.claude >= BUDGET.claude) throw new Error('Claude budget spent');
    spent.claude++;
    log(`Claude session ${name}…`);
    const input = `${JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } })}\n`;
    const res = await run(claude, claudeArgs, { env: sessionEnv, cwd: work, input });
    writeFileSync(join(out, `claude-${name}.jsonl`), res.stdout, { mode: 0o600 });
    const s = summarizeClaude(res.stdout);
    if (res.code !== 0) s.exit = { code: res.code, stderr: clip(res.stderr) };
    report.claude[name] = s;
  };

  try {
    if (!o.skipLogin) {
      log(
        `A fresh Claude config dir: ${configDir}\nType /login, sign in with the owner's claude.ai account, then /exit.`,
      );
      const r = spawnSync(claude, [], { env: { ...base, CLAUDE_CONFIG_DIR: configDir }, stdio: 'inherit', cwd: work });
      if (r.status !== 0) report.notes.push(`the interactive claude exited with ${r.status}`);
    }
    await session('login_publish', PROMPTS.publish, loginEnv);
    if (o.artifact) await session('login_read', PROMPTS.read(o.artifact), loginEnv);
    if (injected) {
      const empty = join(work, 'claude-empty');
      mkdirSync(empty, { mode: 0o700 });
      await session('env_token', PROMPTS.publish, {
        ...base,
        CLAUDE_CONFIG_DIR: empty,
        CLAUDE_CODE_ARTIFACT: '1',
        CLAUDE_CODE_OAUTH_TOKEN: injected,
      });
    } else report.notes.push('CLAUDE_CODE_OAUTH_TOKEN not set: the injected-token session was skipped');

    if (o.codexHome) {
      spent.codex++;
      log('Codex image call…');
      const cwd = join(work, 'codex');
      mkdirSync(cwd);
      const images = join(o.codexHome, 'generated_images');
      const before = listFiles(images);
      const res = await run(
        codex,
        [
          'exec',
          '--json',
          '--skip-git-repo-check',
          '--dangerously-bypass-approvals-and-sandbox',
          '-c',
          'model_reasoning_effort=low',
          PROMPTS.codex,
        ],
        { env: { ...base, CODEX_HOME: o.codexHome }, cwd, input: '' },
      );
      writeFileSync(join(out, 'codex.jsonl'), res.stdout, { mode: 0o600 });
      const files = [
        ...[...listFiles(images)].filter(([p]) => !before.has(p)).map(([p, size]) => ({ path: join(images, p), size })),
        ...[...listFiles(cwd)].map(([p, size]) => ({ path: `<cwd>/${p}`, size })),
      ];
      report.codex = summarizeCodex(res.stdout, files);
      if (res.code !== 0) report.codex.exit = { code: res.code, stderr: clip(res.stderr) };
    }
  } finally {
    if (!o.keepLogin && !o.configDir) rmSync(configDir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
  report.verdict = verdict(report);
  writeFileSync(join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  const md = [
    `# Design tools live check (VM-537) — ${report.at}`,
    '',
    ...report.verdict.map((l) => `- ${l}`),
    '',
    `Spent: ${spent.claude} Claude session(s), ${spent.codex} Codex call(s).`,
    ...report.notes.map((n) => `Note: ${n}.`),
    '',
    'Details: report.json (redacted). The claude-*.jsonl / codex.jsonl transcripts are private: do not commit them.',
    '',
  ].join('\n');
  writeFileSync(join(out, 'report.md'), md, { mode: 0o600 });
  log(md);
  log(`Report: ${out}/report.md`);
  return { out, report };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
