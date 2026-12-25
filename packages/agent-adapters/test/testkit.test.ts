// Provider test kit (task 216, SPEC §17.31): the mock `claude`/`codex` CLIs run as real child processes with the argv
// the adapters build, and the adapters must parse their output exactly like the recorded/synthetic fixtures.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, AgentRunSpec, ProviderAdapter } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/claude.js';
import { CodexAdapter } from '../src/codex.js';
import { renderMcpConfig, type McpServerSpec } from '../src/mcp.js';
import {
  CLAUDE_MOCK_VERSION,
  CODEX_MOCK_VERSION,
  delayMs,
  installMockTools,
  parseScenario,
} from '../testkit/index.mjs';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const fixtureLines = (provider: string, name: string) =>
  readFileSync(join(FIXTURES, provider, `${name}.jsonl`), 'utf8').split('\n');
// Account-wide limit windows (task 528) depend on the CLI version and when it reports them: not part of the shape.
const drop = (events: AgentEvent[]) => events.filter((e) => e.kind !== 'rate_windows');
const kinds = (events: AgentEvent[]) => drop(events).map((e) => e.kind);
const ofKind = <K extends AgentEvent['kind']>(events: AgentEvent[], kind: K) =>
  events.filter((e): e is Extract<AgentEvent, { kind: K }> => e.kind === kind);

let root: string;
let claudeBin: string;
let codexBin: string;
let claude: ClaudeCodeAdapter;
let codex: CodexAdapter;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'vibem-testkit-'));
  const { bin } = installMockTools(join(root, 'tools', 'mock'));
  claudeBin = bin.claude!;
  codexBin = bin.codex!;
  claude = new ClaudeCodeAdapter({ bin: claudeBin });
  codex = new CodexAdapter({ bin: codexBin });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

interface RunResult {
  lines: string[];
  events: AgentEvent[];
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

let dirSeq = 0;
function workdir(): string {
  const dir = join(root, `ws-${++dirSeq}`);
  execFileSync('mkdir', ['-p', dir]);
  return dir;
}

/** Runs the adapter's command against the installed mock, like the runtime would (argv, env, stdin, cwd). */
function run(
  adapter: ProviderAdapter,
  spec: Partial<AgentRunSpec> & { cwd: string },
  scenario: string,
  opts: {
    /** SIGTERM after this long (and, with `stopWhenEvents`, only once that many events were read). */
    stopAfterMs?: number;
    /** Events to read before the stop (VM-647): under load the mock may print nothing within `stopAfterMs`. */
    stopWhenEvents?: number;
    extraEnv?: Record<string, string>;
  } = {},
): Promise<RunResult> {
  const cmd = adapter.command({ runId: 'R1', prompt: 'Do the task.', model: 'haiku', effort: 'low', ...spec });
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: root,
    VIBEM_MOCK_STATE_DIR: join(root, 'state'),
    VIBEM_MOCK_SCENARIO: scenario,
    GIT_AUTHOR_NAME: 'Mock',
    GIT_AUTHOR_EMAIL: 'mock@example.invalid',
    GIT_COMMITTER_NAME: 'Mock',
    GIT_COMMITTER_EMAIL: 'mock@example.invalid',
    ...cmd.env,
    ...opts.extraEnv,
  };
  return new Promise((resolve, reject) => {
    const child = spawn(cmd.argv[0]!, cmd.argv.slice(1), { cwd: spec.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let stderr = '';
    let due = false;
    const events = () =>
      out
        .split('\n')
        .slice(0, -1)
        .flatMap((l) => (l ? adapter.parse(l) : [])).length;
    const maybeStop = () => {
      if (due && events() >= (opts.stopWhenEvents ?? 0)) child.kill('SIGTERM');
    };
    child.stdout.setEncoding('utf8').on('data', (c: string) => {
      out += c;
      maybeStop();
    });
    child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    child.on('error', reject);
    if (opts.stopAfterMs) {
      setTimeout(() => {
        due = true;
        maybeStop();
      }, opts.stopAfterMs);
    }
    child.on('close', (code, signal) => {
      const lines = out.split('\n').filter((l) => l.length > 0);
      resolve({ lines, events: lines.flatMap((l) => adapter.parse(l)), code, signal, stderr });
    });
    child.stdin.end(cmd.stdin ?? '');
  });
}

const yaml = (...lines: string[]) => `${lines.join('\n')}\n`;

describe('mock claude: conformance with the Claude fixtures', () => {
  it('tool call + text: same event kinds as the recorded run, the tool really runs', async () => {
    const cwd = workdir();
    writeFileSync(join(cwd, 'note.txt'), 'the secret word is pineapple\n');
    const r = await run(
      claude,
      { cwd },
      yaml('turns:', '  - steps:', '      - read: note.txt', '      - text: pineapple'),
    );
    expect(r.code).toBe(0);
    const recorded = fixtureLines('claude', 'tool-call').flatMap((l) => claude.parse(l));
    expect(kinds(r.events)).toEqual(kinds(recorded));
    expect(ofKind(r.events, 'tool')[0]).toEqual({
      kind: 'tool',
      name: 'Read',
      input: { file_path: join(cwd, 'note.txt') },
    });
    expect(ofKind(r.events, 'text')[0]).toEqual({ kind: 'text', text: 'pineapple' });
    expect(ofKind(r.events, 'usage')[0]).toMatchObject({ model: 'claude-haiku-5-5', usage: { requests: 2 } });
    expect(ofKind(r.events, 'result')[0]).toEqual({ kind: 'result', ok: true, summary: 'pineapple' });
    expect(ofKind(r.events, 'context').at(-1)).toEqual({ kind: 'context', window: 1000000, model: 'claude-haiku-5-5' });
    // The tool result carries the real file content.
    const toolResult = r.lines.map((l) => JSON.parse(l)).find((e) => e.type === 'user');
    expect(toolResult.message.content[0].content).toContain('the secret word is pineapple');
  });

  it('resume by session id keeps the session; per-turn usage; unknown ids fail like the CLI', async () => {
    const cwd = workdir();
    const scenario = yaml('turns:', '  - steps: [{ text: pineapple }]', '  - steps: [{ text: PINEAPPLE }]');
    const first = await run(claude, { cwd }, scenario);
    const sessionId = ofKind(first.events, 'session')[0]!.sessionId;
    const second = await run(claude, { cwd, resumeSessionId: sessionId }, scenario);
    expect(second.code).toBe(0);
    const recorded = fixtureLines('claude', 'resume').flatMap((l) => claude.parse(l));
    expect(kinds(second.events)).toEqual(kinds(recorded));
    expect(ofKind(second.events, 'session')).toEqual([{ kind: 'session', sessionId }]);
    expect(ofKind(second.events, 'text')).toEqual([{ kind: 'text', text: 'PINEAPPLE' }]);
    expect(ofKind(second.events, 'usage')[0]!.usage.requests).toBe(1);
    const result = JSON.parse(second.lines.at(-1)!);
    expect(result.total_cost_usd).toBeGreaterThan(result.model_usage_since_last_result['claude-haiku-5-5'].costUSD);

    const unknown = await run(claude, { cwd, resumeSessionId: 'no-such-session' }, scenario);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toMatch(/No conversation found with session ID: no-such-session/);
  });

  it('usage limit: same kinds as the fixture; structured and text reset times agree', async () => {
    const r = await run(claude, { cwd: workdir() }, yaml('steps:', '  - limit: { resets_in_minutes: 90 }'));
    expect(r.code).toBe(1);
    const fixture = fixtureLines('claude', 'usage-limit').flatMap((l) => claude.parse(l));
    expect(kinds(r.events)).toEqual(kinds(fixture));
    const limits = ofKind(r.events, 'limit');
    expect(limits.every((l) => l.reason === 'usage')).toBe(true);
    const resetAt = Date.parse(limits[0]!.resetAt!);
    expect(Math.abs(resetAt - (Date.now() + 90 * 60_000))).toBeLessThan(2 * 60_000);
    expect(limits[1]!.resetAt).toBe(limits[0]!.resetAt);
    expect(limits[1]!.message).toMatch(/^You've hit your session limit · resets \d/);
    expect(ofKind(r.events, 'result')[0]).toMatchObject({ ok: false });
  });

  it('credit exhaustion: credits limits without reset, like the fixture', async () => {
    const r = await run(claude, { cwd: workdir() }, 'credits');
    const fixture = fixtureLines('claude', 'credits').flatMap((l) => claude.parse(l));
    expect(kinds(r.events)).toEqual(kinds(fixture));
    expect(r.code).toBe(1);
    for (const l of ofKind(r.events, 'limit')) {
      expect(l.reason).toBe('credits');
      expect(l.resetAt).toBeUndefined();
    }
  });

  it("limit wording in the agent's own prose is never a limit", async () => {
    const prose = `Done. Note: the retry logic now handles "You've hit your session limit · resets 3:30pm".`;
    const r = await run(claude, { cwd: workdir() }, JSON.stringify({ steps: [{ text: prose }] }));
    const fixture = fixtureLines('claude', 'limit-in-prose').flatMap((l) => claude.parse(l));
    expect(kinds(r.events)).toEqual(kinds(fixture));
    expect(ofKind(r.events, 'limit')).toEqual([]);
  });

  it('auth invalid: an authentication_failed error and a failed result, exit 1', async () => {
    const r = await run(claude, { cwd: workdir() }, 'auth-invalid');
    expect(r.code).toBe(1);
    expect(kinds(r.events)).toEqual(['session', 'error', 'error', 'result']);
    expect(ofKind(r.events, 'error')[0]!.message).toMatch(/^authentication_failed: .*\/login/);
    expect(ofKind(r.events, 'result')[0]).toMatchObject({ ok: false });
  });

  it('interrupt: the tool call and the ede_diagnostic error result; a resume plays the next turn (VM-1774)', async () => {
    const cwd = workdir();
    const r = await run(claude, { cwd }, 'interrupted');
    expect(r.code).toBe(1);
    expect(ofKind(r.events, 'tool').map((t) => t.name)).toEqual(['Bash']);
    expect(ofKind(r.events, 'error')).toEqual([
      expect.objectContaining({ reason: 'interrupted', message: expect.stringMatching(/stop_reason=tool_use/) }),
    ]);
    expect(ofKind(r.events, 'result')).toEqual([{ kind: 'result', ok: false }]);
    const sessionId = ofKind(r.events, 'session')[0]!.sessionId;
    const resumed = await run(claude, { cwd, resumeSessionId: sessionId }, 'interrupted');
    expect(resumed.code).toBe(0);
    expect(ofKind(resumed.events, 'text').map((t) => t.text)).toEqual([
      'Resumed after the interruption; the proposal is written.',
    ]);
  });

  it('crash: partial output, the exit code, no result', async () => {
    const r = await run(claude, { cwd: workdir() }, 'crash');
    expect(r.code).toBe(3);
    expect(r.stderr).toMatch(/heap out of memory/);
    expect(kinds(r.events)).toEqual(['session', 'text', 'usage_live', 'context']);
  });

  it('malformed line ignored, 2 MB tool result parsed, sub-agent events', async () => {
    const cwd = workdir();
    const r = await run(claude, { cwd }, 'noisy');
    expect(r.code).toBe(0);
    expect(r.lines.some((l) => l.length > 2_000_000)).toBe(true);
    expect(r.lines.some((l) => l.startsWith('{"type":"assistant","message":{"content":[{"type":"te'))).toBe(true);
    const tools = ofKind(r.events, 'tool');
    expect(tools.map((t) => t.name)).toEqual(['Bash', 'Task', 'Bash']);
    expect(tools[1]!.input).toMatchObject({ description: 'Explore the repo', subagent_type: 'Explore' });
    const nested = r.lines
      .map((l) => (l.startsWith('{"type"') ? safeJson(l) : null))
      .filter((e) => e?.parent_tool_use_id);
    expect(nested.length).toBeGreaterThan(0);
    expect(ofKind(r.events, 'result')).toEqual([{ kind: 'result', ok: true, summary: 'All done.' }]);
  });

  it('stall: no exit until stopped by a signal', async () => {
    const started = Date.now();
    // Stopped once its first events are read (VM-647): a busy host may not start the mock within 400 ms.
    const r = await run(claude, { cwd: workdir() }, 'stall', { stopAfterMs: 400, stopWhenEvents: 3 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    expect(r.signal).toBe('SIGTERM');
    expect(kinds(r.events)).toEqual(['session', 'text', 'usage_live', 'context']);
  });

  it('several stream-json messages on stdin (steer) play one turn each', async () => {
    const cwd = workdir();
    const cmd = claude.command({ runId: 'R', prompt: 'Do the task.', model: 'haiku', effort: 'low', cwd });
    const steer = JSON.stringify({ type: 'user', message: { role: 'user', content: 'steer: use tabs' } });
    const r = await new Promise<RunResult>((resolve) => {
      const child = spawn(cmd.argv[0]!, cmd.argv.slice(1), {
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          VIBEM_MOCK_STATE_DIR: join(root, 'state'),
          VIBEM_MOCK_SCENARIO: 'steer',
        },
      });
      let out = '';
      child.stdout.setEncoding('utf8').on('data', (c: string) => (out += c));
      child.on('close', (code, signal) => {
        const lines = out.split('\n').filter(Boolean);
        resolve({ lines, events: lines.flatMap((l) => claude.parse(l)), code, signal, stderr: '' });
      });
      child.stdin.write(cmd.stdin!);
      setTimeout(() => child.stdin.end(`${steer}\n`), 50);
    });
    expect(r.code).toBe(0);
    expect(ofKind(r.events, 'result')).toHaveLength(2);
    // One per turn, like the CLI (VM-2329).
    expect(ofKind(r.events, 'session')).toHaveLength(2);
    expect(ofKind(r.events, 'text').at(-1)!.text).toBe('Understood, changing course: steer: use tabs');
  });

  it('/compact over stream-json input compacts in place: status, manual boundary, then the session goes on (VM-79)', async () => {
    const cwd = workdir();
    const cmd = claude.command({ runId: 'R', prompt: 'Do the task.', model: 'haiku', effort: 'low', cwd });
    const compact = claude.userMessage!('/compact keep the open tasks');
    const steer = JSON.stringify({ type: 'user', message: { role: 'user', content: 'steer: use tabs' } });
    const r = await new Promise<RunResult>((resolve) => {
      const child = spawn(cmd.argv[0]!, cmd.argv.slice(1), {
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          VIBEM_MOCK_STATE_DIR: join(root, 'state'),
          VIBEM_MOCK_SCENARIO: 'steer',
        },
      });
      let out = '';
      child.stdout.setEncoding('utf8').on('data', (c: string) => (out += c));
      child.on('close', (code, signal) => {
        const lines = out.split('\n').filter(Boolean);
        resolve({ lines, events: lines.flatMap((l) => claude.parse(l)), code, signal, stderr: '' });
      });
      child.stdin.write(cmd.stdin!);
      setTimeout(() => child.stdin.write(compact), 50);
      setTimeout(() => child.stdin.end(`${steer}\n`), 100);
    });
    expect(r.code).toBe(0);
    const order = kinds(r.events).filter((k) => ['compacting', 'compaction', 'result', 'text'].includes(k));
    // After the first turn's result: compacting, the boundary and its own result.
    const at = order.indexOf('compacting');
    expect(at).toBeGreaterThan(order.indexOf('result'));
    expect(order.slice(at, at + 3)).toEqual(['compacting', 'compaction', 'result']);
    const [boundary] = ofKind(r.events, 'compaction');
    expect(boundary).toMatchObject({ kind: 'compaction', trigger: 'manual' });
    expect(boundary!.preTokens).toBeGreaterThan(0);
    // The same session continues after it.
    // One per turn, like the CLI (VM-2329).
    expect(ofKind(r.events, 'session')).toHaveLength(2);
    expect(ofKind(r.events, 'text').at(-1)!.text).toBe('Understood, changing course: steer: use tabs');
  });

  it('flags: unknown options and stream-json without --verbose fail like the CLI; --version', () => {
    const exec = (args: string[]) => {
      try {
        return { out: execFileSync(claudeBin, args, { encoding: 'utf8', stdio: 'pipe' }), code: 0 };
      } catch (err) {
        const e = err as { status: number; stderr: string };
        return { out: e.stderr, code: e.status };
      }
    };
    expect(exec(['--version'])).toEqual({ out: `${CLAUDE_MOCK_VERSION}\n`, code: 0 });
    expect(exec(['-p', '--no-such-flag', 'x'])).toMatchObject({
      code: 1,
      out: expect.stringMatching(/unknown option/),
    });
    expect(exec(['-p', '--output-format', 'stream-json', 'x'])).toMatchObject({
      code: 1,
      out: expect.stringMatching(/requires --verbose/),
    });
  });
});

describe('mock codex: conformance with the Codex fixtures', () => {
  it('tool call run: same events as the fixture (shell, MCP, file change, text, usage, result)', async () => {
    const cwd = workdir();
    writeFileSync(join(cwd, 'note.txt'), 'the secret word is mango\n');
    const scenario = yaml(
      'steps:',
      '  - thinking: "**Reading the note file**"',
      '  - shell: cat note.txt',
      '  - mcp: { server: playwright, tool: browser_navigate, args: { url: "http://localhost:3000" } }',
      '  - write: { path: answer.txt, content: mango }',
      '  - text: mango',
    );
    const r = await run(codex, { cwd }, scenario);
    expect(r.code).toBe(0);
    const fixture = fixtureLines('codex', 'tool-call').flatMap((l) => codex.parse(l));
    expect(kinds(r.events)).toEqual(kinds(fixture));
    // Identical tool events (apart from the workspace path).
    expect(r.events.slice(1, 3)).toEqual(fixture.slice(1, 3));
    expect(drop(r.events)[3]).toEqual({
      kind: 'tool',
      name: 'apply_patch',
      input: { changes: [{ path: join(cwd, 'answer.txt'), kind: 'add' }] },
    });
    expect(readFileSync(join(cwd, 'answer.txt'), 'utf8')).toBe('mango');
    const done = r.lines.map(safeJson).find((e) => e?.type === 'item.completed' && e.item.type === 'command_execution');
    expect(done.item).toMatchObject({ aggregated_output: 'the secret word is mango\n', exit_code: 0 });
    expect(ofKind(r.events, 'usage')[0]).toMatchObject({ model: '', usage: { requests: 1 } });
  });

  it('resume keeps the thread id; unknown ids fail', async () => {
    const cwd = workdir();
    const scenario = yaml('turns:', '  - steps: [{ text: mango }]', '  - steps: [{ text: MANGO }]');
    const first = await run(codex, { cwd }, scenario);
    const threadId = ofKind(first.events, 'session')[0]!.sessionId;
    expect(threadId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/);
    const second = await run(codex, { cwd, resumeSessionId: threadId }, scenario);
    const fixture = fixtureLines('codex', 'resume').flatMap((l) => codex.parse(l));
    expect(kinds(second.events)).toEqual(kinds(fixture));
    expect(ofKind(second.events, 'session')).toEqual([{ kind: 'session', sessionId: threadId }]);
    expect(ofKind(second.events, 'text')).toEqual([{ kind: 'text', text: 'MANGO' }]);
    // The resumed process reports the thread's running total, like the real CLI (VM-2252).
    const [one, two] = [first, second].map((r) => ofKind(r.events, 'usage')[0]!.usage);
    expect(two!.input).toBeGreaterThan(one!.input + 1000);
    expect(two!.output).toBeGreaterThan(one!.output);
    const unknown = await run(codex, { cwd, resumeSessionId: 'nope' }, scenario);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toMatch(/no rollout found for thread id nope/);
  });

  it('usage limit with a relative reset time, like the fixture', async () => {
    const r = await run(codex, { cwd: workdir() }, 'usage-limit');
    expect(r.code).toBe(1);
    const fixture = fixtureLines('codex', 'usage-limit').flatMap((l) => codex.parse(l));
    // The scenario says something first; the failure tail matches the fixture exactly.
    expect(kinds(r.events)).toEqual(['session', 'text', ...kinds(fixture).slice(1)]);
    for (const l of ofKind(r.events, 'limit')) {
      expect(l.reason).toBe('usage');
      expect(Math.abs(Date.parse(l.resetAt!) - (Date.now() + 90 * 60_000))).toBeLessThan(2 * 60_000);
    }
  });

  it('credits: quota errors are credits limits', async () => {
    const r = await run(codex, { cwd: workdir() }, 'credits');
    expect(r.code).toBe(1);
    expect(ofKind(r.events, 'limit').map((l) => l.reason)).toEqual(['credits', 'credits']);
  });

  it('auth invalid (refresh token used): exactly the recorded event sequence', async () => {
    const r = await run(codex, { cwd: workdir() }, 'auth-invalid');
    expect(r.code).toBe(1);
    const fixture = fixtureLines('codex', 'auth-failed').flatMap((l) => codex.parse(l));
    expect(kinds(r.events)).toEqual(kinds(fixture));
    expect(r.events.slice(1)).toEqual(fixture.slice(1));
  });

  it("limit wording in the agent's prose is not a limit; crash exit code; malformed lines ignored", async () => {
    const prose = `Added handling for "You've hit your usage limit ... try again in 2 hours".`;
    const ok = await run(
      codex,
      { cwd: workdir() },
      JSON.stringify({ steps: [{ malformed: 'WARN junk' }, { text: prose }] }),
    );
    const fixture = fixtureLines('codex', 'limit-in-prose').flatMap((l) => codex.parse(l));
    expect(kinds(ok.events)).toEqual(kinds(fixture));
    expect(ok.lines).toContain('WARN junk');
    const crash = await run(codex, { cwd: workdir() }, 'crash');
    expect(crash.code).toBe(3);
    expect(ofKind(crash.events, 'result')).toEqual([]);
  });

  it('flags: exec only; refuses a non-repo dir without --skip-git-repo-check; --version', () => {
    const exec = (args: string[], cwd = root) => {
      try {
        return { out: execFileSync(codexBin, args, { cwd, encoding: 'utf8', stdio: 'pipe' }), code: 0 };
      } catch (err) {
        const e = err as { status: number; stderr: string };
        return { out: e.stderr, code: e.status };
      }
    };
    expect(exec(['--version'])).toEqual({ out: `${CODEX_MOCK_VERSION}\n`, code: 0 });
    expect(exec(['exec', '--bogus', 'x'])).toMatchObject({
      code: 2,
      out: expect.stringMatching(/unexpected argument/),
    });
    expect(exec(['exec', '--json', 'x'], workdir())).toMatchObject({ code: 1, out: expect.stringMatching(/trusted/) });
  });
});

describe('mock CLIs: the MCP servers they were given (task 292)', () => {
  const servers: McpServerSpec[] = [
    { name: 'pw', transport: 'stdio', command: 'playwright-mcp', args: [], env: {}, providers: ['claude', 'codex'] },
    {
      name: 'gitea',
      transport: 'stdio',
      command: 'gitea-mcp',
      args: ['-t', 'stdio'],
      env: { GITEA_HOST: '${VIBEM_GITEA_URL}', GITEA_ACCESS_TOKEN: '${VIBEM_GIT_TOKEN}' },
      providers: ['claude', 'codex'],
    },
  ];
  const runEnv = { VIBEM_GITEA_URL: 'http://gitea:3000', VIBEM_GIT_TOKEN: 'tok-123' };
  const scenario = yaml('steps:', '  - text: "mcp={{mcp}}"');

  it('claude: --mcp-config file servers with their env resolved', async () => {
    const cwd = workdir();
    const r = renderMcpConfig('claude', servers, runEnv);
    const file = join(cwd, 'mcp.json');
    writeFileSync(file, r.content);
    const ok = await run(claude, { cwd, mcpConfigPath: file }, scenario, { extraEnv: r.env });
    expect(ofKind(ok.events, 'text')[0]?.text).toBe('mcp=gitea,pw');
    const missing = await run(claude, { cwd, mcpConfigPath: file }, scenario);
    expect(ofKind(missing.events, 'text')[0]?.text).toBe('mcp=gitea!missing:GITEA_HOST,pw');
    const none = await run(claude, { cwd }, scenario);
    expect(ofKind(none.events, 'text')[0]?.text).toBe('mcp=');
  });

  it('codex: -c mcp_servers overrides with env_vars resolved', async () => {
    const cwd = workdir();
    execFileSync('git', ['init', '-q'], { cwd });
    const r = renderMcpConfig('codex', servers, runEnv);
    const ok = await run(codex, { cwd, configOverrides: r.overrides }, scenario, { extraEnv: r.env });
    expect(ok.code).toBe(0);
    expect(ofKind(ok.events, 'text')[0]?.text).toBe('mcp=gitea,pw');
    const missing = await run(codex, { cwd, configOverrides: r.overrides }, scenario);
    expect(ofKind(missing.events, 'text')[0]?.text).toBe('mcp=gitea!missing:GITEA_HOST,pw');
  });
});

describe('scenario effects in a git repo', () => {
  for (const [name, adapterOf] of [
    ['claude', () => claude],
    ['codex', () => codex],
  ] as const) {
    it(`${name}: dev-session edits a file and commits it; the resumed turn sees the commit`, async () => {
      const cwd = workdir();
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
      writeFileSync(join(cwd, 'README.md'), '# repo\n');
      execFileSync('git', ['add', '-A'], { cwd });
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init'], {
        cwd,
      });
      const adapter = adapterOf();
      const r = await run(adapter, { cwd }, 'dev-session');
      expect(r.code).toBe(0);
      expect(readFileSync(join(cwd, 'src', 'hello.txt'), 'utf8')).toBe('hello VibeMachine\n');
      const log = execFileSync('git', ['log', '--format=%s'], { cwd, encoding: 'utf8' });
      expect(log.split('\n')[0]).toBe('feat: add greeting');
      expect(execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' })).toBe('');
      expect(ofKind(r.events, 'usage')[0]!.usage).toMatchObject({ input: 1200, output: 340, cache_read: 18000 });
      const sessionId = ofKind(r.events, 'session')[0]!.sessionId;
      const resumed = await run(adapter, { cwd, resumeSessionId: sessionId }, 'dev-session');
      expect(resumed.lines.join('\n')).toContain('feat: add greeting');
      expect(ofKind(resumed.events, 'text').at(-1)!.text).toBe('The last commit is the greeting.');
    });
  }
});

describe('scenario DSL', () => {
  it('normalises steps and rejects invalid ones', () => {
    const s = parseScenario(
      yaml(
        'name: x',
        'turns:',
        '  - match: hello',
        '    steps:',
        '      - just text',
        '      - commit: "fix: it\'s done"',
        '      - vibem: task done 12',
        '      - auth: invalid',
        '    usage: { input: 1, output: 2 }',
      ),
    );
    expect(s.turns[0]!.match!.test('HELLO there')).toBe(true);
    expect(s.turns[0]!.steps).toEqual([
      { type: 'text', text: 'just text' },
      { type: 'shell', command: `git add -A && git commit -q -m 'fix: it'\\''s done'`, description: 'Commit changes' },
      { type: 'shell', command: 'vibem task done 12' },
      { type: 'auth', variant: 'invalid' },
    ]);
    expect(() => parseScenario('steps:\n  - { text: a, shell: b }\n')).toThrow(/exactly one/);
    expect(() => parseScenario('steps:\n  - { nope: 1 }\n')).toThrow(/exactly one/);
    expect(() => parseScenario('steps:\n  - subagent: { steps: [{ crash: 1 }] }\n')).toThrow(/not allowed/);
    expect(() => parseScenario('- a list\n')).toThrow(/mapping/);
  });

  it('installs launchers with a baked default scenario that the env var overrides', async () => {
    const { bin } = installMockTools(join(root, 'tools', 'claude', 'mock'), { tools: ['claude'], scenario: 'crash' });
    expect(Object.keys(bin)).toEqual(['claude']);
    const adapter = new ClaudeCodeAdapter({ bin: bin.claude! });
    const baked = await run(adapter, { cwd: workdir() }, '');
    expect(baked.code).toBe(3);
    const overridden = await run(adapter, { cwd: workdir() }, 'happy');
    expect(overridden.code).toBe(0);
  });

  it('bakes an inline JSON scenario with braces and quotes intact (task 212)', async () => {
    const scenario = JSON.stringify({ steps: [{ shell: 'echo \'{a}\' "$HOME"' }, { text: 'baked {inline}' }] });
    const { bin } = installMockTools(join(root, 'tools', 'claude', 'inline'), { tools: ['claude'], scenario });
    const r = await run(new ClaudeCodeAdapter({ bin: bin.claude! }), { cwd: workdir() }, '');
    expect(r.code).toBe(0);
    expect(ofKind(r.events, 'text').map((e) => e.text)).toContain('baked {inline}');
  });

  it('templates and the invocation log', async () => {
    const cwd = workdir();
    const log = join(root, 'invocations.jsonl');
    const r = await run(
      claude,
      { cwd, prompt: 'build it' },
      JSON.stringify({ steps: [{ text: '{{prompt}} in {{cwd}} ({{env.X_NAME}})' }] }),
      {
        extraEnv: { VIBEM_MOCK_LOG: log, X_NAME: 'xyz' },
      },
    );
    expect(ofKind(r.events, 'text')[0]!.text).toBe(`build it in ${cwd} (xyz)`);
    const records = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(records.some((rec) => rec.prompt === 'build it')).toBe(true);
    expect(records[0].argv).toContain('--strict-mcp-config');
  });
});

describe('mock CLIs: the time scale of delay steps (VM-1495)', () => {
  it('delayMs scales by VIBEM_MOCK_TIME_SCALE; unset, empty or invalid keeps the real delay', () => {
    expect(delayMs(3000, {})).toBe(3000);
    expect(delayMs(3000, { VIBEM_MOCK_TIME_SCALE: '' })).toBe(3000);
    expect(delayMs(3000, { VIBEM_MOCK_TIME_SCALE: '0.01' })).toBe(30);
    expect(delayMs(3000, { VIBEM_MOCK_TIME_SCALE: '0' })).toBe(0);
    expect(delayMs(3000, { VIBEM_MOCK_TIME_SCALE: '2' })).toBe(6000);
    expect(delayMs(3000, { VIBEM_MOCK_TIME_SCALE: 'fast' })).toBe(3000);
    expect(delayMs(3000, { VIBEM_MOCK_TIME_SCALE: '-1' })).toBe(3000);
  });

  // VM-2124: load-independent bounds. The scaled run's delay is 10 min scaled down to 60 ms, so it finishes far below
  // the 10 min only when the scale applied, however slow the process start is on a busy gate (a 1.5 s delay compared
  // with a whole mock CLI start failed there); the unscaled run is only bounded from below.
  for (const provider of ['claude', 'codex'] as const) {
    it(`${provider}: a scaled delay step finishes early, an unscaled one waits`, { timeout: 60_000 }, async () => {
      const adapter = provider === 'claude' ? claude : codex;
      const steps = (delay: number) => JSON.stringify({ steps: [{ text: 'before' }, { delay }, { text: 'after' }] });
      let t = Date.now();
      const fast = await run(adapter, { cwd: workdir() }, steps(600_000), {
        extraEnv: { VIBEM_MOCK_TIME_SCALE: '0.0001' },
      });
      const fastMs = Date.now() - t;
      expect(ofKind(fast.events, 'text').map((e) => e.text)).toEqual(['before', 'after']);
      expect(fastMs).toBeLessThan(50_000);
      t = Date.now();
      const real = await run(adapter, { cwd: workdir() }, steps(1500));
      expect(Date.now() - t).toBeGreaterThanOrEqual(1500);
      expect(ofKind(real.events, 'text').map((e) => e.text)).toEqual(['before', 'after']);
    });
  }
});

function safeJson(line: string) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}
