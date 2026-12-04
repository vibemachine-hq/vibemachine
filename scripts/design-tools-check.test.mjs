// Design tools live check (task VM-537): the sessions it starts, the budget, the report — with stand-in CLIs.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BUDGET, main, redact, summarizeClaude, summarizeCodex, verdict } from './design-tools-check.mjs';

const dir = mkdtempSync(join(tmpdir(), 'vibem-design-check-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const line = (o) => JSON.stringify(o);
/** A fake injected token, built from parts so no key-shaped literal sits in the tree. */
const FAKE_TOKEN = ['sk', 'ant', 'oat01', 'notarealtoken'].join('-');
const init = (tools) =>
  line({ type: 'system', subtype: 'init', tools, apiKeySource: 'none', claude_code_version: '9.9.9' });

/**
 * A stand-in `claude`: records its env and stdin, then prints an init event — with the Artifact tools only when it has
 * a login (no injected token) and CLAUDE_CODE_ARTIFACT=1 — a tool call and a result.
 */
function fakeClaude(calls) {
  const file = join(dir, 'claude.mjs');
  writeFileSync(
    file,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const input = readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2), input, config: process.env.CLAUDE_CONFIG_DIR, artifact: process.env.CLAUDE_CODE_ARTIFACT ?? null, token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null }) + '\\n');
const login = !process.env.CLAUDE_CODE_OAUTH_TOKEN;
const tools = ['Bash', 'DesignSync', ...(process.env.CLAUDE_CODE_ARTIFACT === '1' ? ['Artifact', 'ArtifactData', 'ArtifactComments', 'ArtifactCheck'] : [])];
const out = [${JSON.stringify(init([]))}.replace('"tools":[]', '"tools":' + JSON.stringify(tools))];
out.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Artifact', input: { action: 'publish' } }] } }));
out.push(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: !login, content: login ? 'https://claude.ai/artifact/abc owner@example.com' : 'Artifacts need a claude.ai login, but this session authenticates with a credential injected by its host environment' }] } }));
out.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: login ? 'https://claude.ai/artifact/abc' : 'NO_ARTIFACT_TOOL', usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.001 }));
console.log(out.join('\\n'));
`,
  );
  chmodSync(file, 0o755);
  return file;
}

/** A stand-in `codex` that "generates" an image into $CODEX_HOME/generated_images. */
function fakeCodex() {
  const file = join(dir, 'codex.mjs');
  writeFileSync(
    file,
    `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const d = join(process.env.CODEX_HOME, 'generated_images', 's1');
mkdirSync(d, { recursive: true });
writeFileSync(join(d, 'icon.png'), 'png');
console.log([
  { type: 'thread.started', thread_id: 'x' },
  { type: 'item.completed', item: { id: 'i1', type: 'image_generation_call', result: 'BASE64…', status: 'completed' } },
  { type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: d + '/icon.png' } },
  { type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } },
].map((e) => JSON.stringify(e)).join('\\n'));
`,
  );
  chmodSync(file, 0o755);
  return file;
}

describe('design tools live check (VM-537)', () => {
  it('runs at most the approved sessions, keeps the injected token out of the login sessions and reports', async () => {
    const calls = join(dir, 'calls.jsonl');
    const config = join(dir, 'login');
    const codexHome = join(dir, 'codex-home');
    mkdirSync(config);
    mkdirSync(codexHome);
    const out = join(dir, 'out');
    const logs = [];
    const { report } = await main(
      [
        '--skip-login',
        '--config-dir',
        config,
        '--artifact',
        'https://claude.ai/artifact/XYZ',
        '--codex-home',
        codexHome,
        '--out',
        out,
      ],
      {
        PATH: process.env.PATH,
        HOME: dir,
        VIBEM_DESIGN_CHECK_CLAUDE: fakeClaude(calls),
        VIBEM_DESIGN_CHECK_CODEX: fakeCodex(),
        CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN,
      },
      (l) => logs.push(l),
    );
    const seen = readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(seen).toHaveLength(BUDGET.claude);
    expect(seen.map((s) => [s.config === config, s.artifact, s.token])).toEqual([
      [true, '1', null],
      [true, '1', null],
      [false, '1', FAKE_TOKEN],
    ]);
    expect(seen[0].args).toEqual(
      expect.arrayContaining(['-p', '--model', 'haiku', '--effort', 'low', '--max-turns', '4']),
    );
    expect(JSON.parse(seen[1].input).message.content).toContain('https://claude.ai/artifact/XYZ');
    // Artifact publishes a file, so the publish session may write one (VM-558).
    expect(JSON.parse(seen[0].input).message.content).toContain('with the Write tool');
    expect(report.spent).toEqual({ claude: 3, codex: 1 });
    expect(report.claude.login_publish.artifact_tools).toEqual([
      'Artifact',
      'ArtifactData',
      'ArtifactComments',
      'ArtifactCheck',
    ]);
    expect(report.claude.env_token.calls[0].error).toMatch(/injected by its host/);
    expect(report.codex.item_types).toEqual(['image_generation_call', 'agent_message']);
    expect(report.codex.image_items[0].keys).toEqual(['id', 'result', 'status', 'type']);
    expect(report.codex.files).toEqual([{ path: join(codexHome, 'generated_images', 's1', 'icon.png'), size: 3 }]);
    expect(report.verdict).toEqual([
      'Full claude.ai login + CLAUDE_CODE_ARTIFACT=1: Artifact tools listed (Artifact, ArtifactData, ArtifactComments, ArtifactCheck); publish worked.',
      'Reading the given artifact: worked.',
      'Injected token (CLAUDE_CODE_OAUTH_TOKEN) + CLAUDE_CODE_ARTIFACT=1: tools listed, refused.',
      `Codex image_gen: image produced (${join(codexHome, 'generated_images', 's1', 'icon.png')}).`,
    ]);
    // The report never carries the token or an e-mail address; the given config dir is kept.
    const json = readFileSync(join(out, 'report.json'), 'utf8');
    expect(json).not.toContain('notarealtoken');
    expect(json).not.toContain('owner@example.com');
    expect(readFileSync(join(out, 'report.md'), 'utf8')).toContain('Spent: 3 Claude session(s), 1 Codex call(s).');
    expect(existsSync(config)).toBe(true);
    expect(logs.at(-1)).toBe(`Report: ${out}/report.md`);
  });

  it('without a token or --artifact or --codex-home: one Claude session only', async () => {
    const calls = join(dir, 'calls-min.jsonl');
    const config = join(dir, 'login-min');
    mkdirSync(config);
    const { report } = await main(
      ['--skip-login', '--config-dir', config, '--out', join(dir, 'out-min')],
      { PATH: process.env.PATH, HOME: dir, VIBEM_DESIGN_CHECK_CLAUDE: fakeClaude(calls) },
      () => {},
    );
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(report.spent).toEqual({ claude: 1, codex: 0 });
    expect(report.codex).toBeNull();
    expect(report.notes).toEqual(['CLAUDE_CODE_OAUTH_TOKEN not set: the injected-token session was skipped']);
  });

  it('summaries: no init → no tools listed; codex errors become the message; verdict without Artifact tools', () => {
    const s = summarizeClaude(`${line({ type: 'result', subtype: 'error_max_turns', is_error: true })}\nnot json`);
    expect(s).toMatchObject({ tools_listed: false, artifact_tools: [], design_sync: false, result: 'error_max_turns' });
    const c = summarizeCodex(line({ type: 'turn.failed', error: { message: 'image_gen is not available' } }), []);
    expect(c.message).toBe('image_gen is not available');
    const none = summarizeClaude(init(['Bash', 'DesignSync']));
    expect(none.design_sync).toBe(true);
    expect(verdict({ claude: { login_publish: none }, codex: c })).toEqual([
      'Full claude.ai login + CLAUDE_CODE_ARTIFACT=1: no Artifact tools listed.',
      'Codex image_gen: no image.',
    ]);
    expect(redact(`a ${FAKE_TOKEN} b me@example.org eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIx.c2ln`)).toBe(
      'a sk-ant-… b …@… …jwt…',
    );
  });
});
