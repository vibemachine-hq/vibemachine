// Record & replay (task 217, SPEC §17.31): a recorded session (the fixtures) becomes a scenario; replaying it through
// the mock CLI — with the argv the adapters build — gives the same normalised transcript. The mock's own output
// conforms to the output schema the conformance check applies to real CLIs.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderAdapter } from '@vibem/shared';
import YAML from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/claude.js';
import { CodexAdapter } from '../src/codex.js';
import { checkConformance, formatDrift } from '../src/conformance.js';
import {
  MOCK_CLI,
  SCENARIO_DIR,
  installMockTools,
  normaliseTranscript,
  parseScenario,
  recordScenario,
  scenarioYaml,
  unwrapShell,
} from '../testkit/index.mjs';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const fixture = (provider: string, name: string) => readFileSync(join(FIXTURES, provider, `${name}.jsonl`), 'utf8');

let root: string;
let adapters: Record<'claude' | 'codex', ProviderAdapter>;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'vibem-record-'));
  const { bin } = installMockTools(join(root, 'tools', 'mock'));
  adapters = { claude: new ClaudeCodeAdapter({ bin: bin.claude! }), codex: new CodexAdapter({ bin: bin.codex! }) };
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

let seq = 0;
function workdir(): string {
  const dir = join(root, `ws-${++seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Runs the provider's adapter command against the installed mock with an inline scenario; stdout lines. */
function replay(
  provider: 'claude' | 'codex',
  scenario: string,
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<{ lines: string[]; code: number | null }> {
  const cmd = adapters[provider].command({ runId: 'R1', prompt: 'Do the task.', model: 'haiku', effort: 'low', cwd });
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
    ...extraEnv,
  };
  return new Promise((resolve, reject) => {
    const child = spawn(cmd.argv[0]!, cmd.argv.slice(1), { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (c: string) => (out += c));
    child.stderr.resume();
    child.on('error', reject);
    child.on('close', (code) => resolve({ lines: out.split('\n').filter((l) => l.length > 0), code }));
    child.stdin.end(cmd.stdin ?? '');
  });
}

const RECORDED = {
  claude: ['tool-call', 'resume', 'usage-limit', 'credits', 'limit-in-prose'],
  codex: [
    'recorded-tool-call',
    'recorded-resume',
    'recorded-401',
    'auth-failed',
    'tool-call',
    'resume',
    'usage-limit',
    'limit-in-prose',
  ],
} as const;

describe('record → replay gives the same normalised transcript', () => {
  for (const provider of ['claude', 'codex'] as const) {
    for (const name of RECORDED[provider]) {
      it(`${provider}/${name}`, async () => {
        const recorded = fixture(provider, name);
        const yaml = scenarioYaml(recordScenario(provider, recorded), `${name}.jsonl`);
        parseScenario(yaml); // valid DSL
        const cwd = workdir();
        const r = await replay(provider, yaml, cwd);
        const want = normaliseTranscript(provider, recorded, { cwd: '/workspace' });
        const got = normaliseTranscript(provider, r.lines, { cwd });
        expect(got).toEqual(want);
        // Same exit code the real CLI would have had: 1 after a failed turn.
        const failed = want.some((e) => e.type === 'turn.failed' || (e.type === 'result' && e.is_error === true));
        expect(r.code).toBe(failed ? 1 : 0);
      });
    }
  }
});

describe('recordScenario', () => {
  it('Claude: tool calls with paths relative to the session cwd, files the transcript showed, usage, session id', () => {
    const doc = recordScenario('claude', fixture('claude', 'tool-call'));
    expect(doc).toEqual({
      name: 'recorded-claude',
      model: 'claude-haiku-5-5',
      session_id: 'ab830ce3-7e86-4471-be18-43d09b9670d5',
      files: { 'note.txt': 'the secret word is pineapple\n' },
      turns: [
        {
          steps: [{ read: 'note.txt' }, { text: 'pineapple' }],
          usage: { input: 4, output: 73, cache_read: 30345, cache_write: 6777, cost_usd: 0.0016957500000000004 },
        },
      ],
    });
  });

  it('Claude: limit with window and reset time; shell, write, edit, MCP, sub-agent and unsupported tools', () => {
    expect(recordScenario('claude', fixture('claude', 'usage-limit')).turns).toEqual([
      {
        steps: [
          {
            limit: {
              window: 'five_hour',
              resets_at: 1795609800,
              message: "You've hit your session limit · resets 3:30pm (UTC)",
            },
          },
        ],
      },
    ]);
    const S = 'sess-1';
    const ev = (o: object) => JSON.stringify({ session_id: S, uuid: 'u', ...o });
    const tool = (id: string, name: string, input: object, parent: string | null = null) =>
      ev({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id, name, input }] },
        parent_tool_use_id: parent,
      });
    const result = (id: string, content: unknown, parent: string | null = null, extra: object = {}) =>
      ev({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
        parent_tool_use_id: parent,
        ...extra,
      });
    const lines = [
      ev({ type: 'system', subtype: 'init', cwd: '/w', model: 'claude-sonnet-5-5', tools: [] }),
      tool('t1', 'Bash', { command: 'cat a.txt', description: 'Show a' }),
      result('t1', 'alpha'),
      tool('t2', 'Edit', { file_path: '/w/b.txt', old_string: 'old', new_string: 'new', replace_all: false }),
      result('t2', 'The file /w/b.txt has been updated successfully.'),
      tool('t3', 'Write', { file_path: '/w/c.txt', content: 'gamma\n' }),
      result('t3', 'File created successfully at: /w/c.txt'),
      tool('t4', 'mcp__gitea__list_issues', { repo: 'x' }),
      result('t4', [{ type: 'text', text: '[]' }]),
      tool('t5', 'Task', { description: 'Look', prompt: 'Find it', subagent_type: 'Explore' }),
      ev({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'found' }] },
        parent_tool_use_id: 't5',
      }),
      result('t5', [{ type: 'text', text: 'It is here' }]),
      tool('t6', 'WebFetch', { url: 'https://example.com' }),
      result('t6', 'page'),
      tool('t7', 'Read', { file_path: '/etc/hosts' }),
      result('t7', '1\tlocalhost'),
      ev({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'All done',
        num_turns: 3,
        total_cost_usd: 0,
        modelUsage: {},
      }),
    ];
    const doc = recordScenario('claude', lines);
    expect(doc.files).toEqual({ 'a.txt': 'alpha', 'b.txt': 'old' });
    expect((doc.turns as { steps: unknown[] }[])[0]).toEqual({
      steps: [
        { shell: { command: 'cat a.txt', description: 'Show a' } },
        { edit: { path: 'b.txt', old: 'old', new: 'new' } },
        { write: { path: 'c.txt', content: 'gamma\n' } },
        { mcp: { server: 'gitea', tool: 'list_issues', args: { repo: 'x' }, result: '[]' } },
        {
          subagent: {
            description: 'Look',
            prompt: 'Find it',
            agent: 'Explore',
            steps: [{ text: 'found' }],
            result: 'It is here',
          },
        },
        { raw: lines[12] },
        { raw: lines[13] },
        // Outside the working directory: replayed verbatim, never touched on replay.
        { raw: lines[14] },
        { raw: lines[15] },
      ],
      result: 'All done',
    });
  });

  it('Codex: commands unwrapped, cat output as a starting file, raw transient errors, failure step', () => {
    const doc = recordScenario('codex', fixture('codex', 'recorded-tool-call'));
    expect(doc).toEqual({
      name: 'recorded-codex',
      session_id: '01a213c3-68c5-7af1-88d5-b9fc019e06c2',
      files: { 'note.txt': 'the secret word is mango\n' },
      turns: [
        {
          steps: [{ shell: 'cat note.txt' }, { text: 'mango' }],
          usage: { input: 3470, output: 41, cache_read: 26368, reasoning: 0 },
        },
      ],
    });
    const limit = recordScenario('codex', fixture('codex', 'usage-limit'));
    expect((limit.turns as { steps: Record<string, unknown>[] }[])[0]!.steps).toEqual([
      { limit: { message: expect.stringMatching(/^You've hit your usage limit/) as unknown } },
    ]);
    expect(unwrapShell(`/usr/bin/bash -lc 'echo '\\''hi'\\'''`)).toBe("echo 'hi'");
    expect(unwrapShell('ls -la')).toBe('ls -la');
  });

  it('Codex: a resumed thread reports its running total; each recorded turn keeps its own usage (VM-2252)', () => {
    const lines = ['recorded-tool-call', 'recorded-resume'].flatMap((n) => fixture('codex', n).trim().split('\n'));
    const { turns } = recordScenario('codex', lines) as { turns: { usage?: object }[] };
    expect(turns.map((t) => t.usage)).toEqual([
      expect.objectContaining({ input: 3470, cache_read: 26368, output: 41 }),
      expect.objectContaining({ input: 253, cache_read: 14720, output: 6 }),
    ]);
  });

  it('a cut recording ends with a crash step', () => {
    const lines = fixture('codex', 'recorded-tool-call').trim().split('\n').slice(0, -1);
    const steps = (recordScenario('codex', lines).turns as { steps: Record<string, unknown>[] }[])[0]!.steps;
    expect(steps.at(-1)).toEqual({ crash: { exit: 1, stderr: 'recorded session ended without turn.completed' } });
  });
});

describe('vibem-mock record (CLI)', () => {
  it('prints the scenario YAML of a transcript file', () => {
    const out = execFileSync(
      process.execPath,
      [MOCK_CLI, 'record', '--provider', 'codex', '--name', 'mango', join(FIXTURES, 'codex', 'recorded-resume.jsonl')],
      { encoding: 'utf8' },
    );
    expect(out).toMatch(/^# Recorded from recorded-resume\.jsonl/);
    expect(YAML.parse(out)).toMatchObject({ name: 'mango', turns: [{ steps: [{ text: 'MANGO' }] }] });
  });

  it('reads stdin with - and refuses a missing provider', () => {
    const out = execFileSync(process.execPath, [MOCK_CLI, 'record', '--provider', 'claude', '-'], {
      encoding: 'utf8',
      input: fixture('claude', 'credits'),
    });
    expect(YAML.parse(out)).toMatchObject({
      turns: [{ steps: [{ credits: { message: 'Credit balance is too low' } }] }],
    });
    expect(() => execFileSync(process.execPath, [MOCK_CLI, 'record', 'x.jsonl'], { stdio: 'pipe' })).toThrow();
  });
});

// Concurrent (VM-1932): each replay is a process that mostly waits; 70 of them one after another made this the slowest
// file of the package. Each gets its own workdir and mock state dir.
describe.concurrent('the mock output conforms to the output schema', () => {
  // One `git init` for all scenarios: each copies it (VM-1495).
  let seed: string | undefined;
  const seedRepo = () => {
    if (seed) return seed;
    seed = join(root, 'seed-repo');
    mkdirSync(seed, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: seed });
    writeFileSync(join(seed, 'README.md'), 'x\n');
    return seed;
  };
  const scenarios = readdirSync(SCENARIO_DIR)
    .filter((f) => f.endsWith('.yaml') && !['hang', 'stall', 'crash'].includes(f.replace(/\.yaml$/, '')))
    .map((f) => f.replace(/\.yaml$/, ''))
    .sort();
  for (const provider of ['claude', 'codex'] as const) {
    for (const name of scenarios) {
      it(`${provider}: ${name}`, async ({ expect }) => {
        const cwd = workdir();
        cpSync(seedRepo(), cwd, { recursive: true });
        // Output shape, not timing: delay steps (loop-runaway's 3 s) run at 1 % (VM-1495).
        const r = await replay(provider, join(SCENARIO_DIR, `${name}.yaml`), cwd, {
          VIBEM_MOCK_TIME_SCALE: '0.01',
          VIBEM_MOCK_STATE_DIR: `${cwd}-state`,
        });
        // `noisy` prints a malformed line on purpose; everything else must be clean.
        const report = checkConformance(provider, r.lines);
        const drift = formatDrift(report.drift.filter((d) => d.kind !== 'malformed'));
        expect(drift).toEqual([]);
        expect(report.events).toBeGreaterThan(0);
      });
    }
  }
});
