// Transcript tool calls and run scans (VM-811; port of the tests of docs/research/vm-801/controller-scan.mjs) on
// synthetic controller lines and on the adapters' recorded Claude/Codex fixtures.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  classifyCommand,
  parseTranscript,
  redactLoose,
  runScanLines,
  scanTotalsLines,
  scanTranscript,
  shellProgram,
  toolCallLine,
  toolErrorLine,
  vibemPath,
} from './transcript-scan.js';

const fixture = (path: string) =>
  readFileSync(new URL(`../../../agent-adapters/test/fixtures/${path}`, import.meta.url), 'utf8')
    .split('\n')
    .filter(Boolean);

let n = 0;
const init = JSON.stringify({
  type: 'system',
  subtype: 'init',
  permissionMode: 'bypassPermissions',
  model: 'claude-opus-5-5',
  claude_code_version: '2.1.332',
  tools: ['Bash', 'Read', 'Skill', 'mcp__vibem__get_node_history'],
  mcp_servers: [
    { name: 'vibem', status: 'connected' },
    { name: 'pw', status: 'failed' },
  ],
  skills: ['vibem:project-setup'],
});
const call = (name: string, input: object, result: string, isError = false) => {
  const id = `toolu_${++n}`;
  return [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } }),
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id, content: result, is_error: isError }] },
    }),
  ];
};

/** A controller session as the VM-801 scan saw them (token in a curl call must not show). */
export const CONTROLLER_LINES = [
  init,
  ...call(
    'Bash',
    { command: 'vibem node show steamdeck' },
    'vibem node: missing or unknown subcommand\n  node ls …',
    true,
  ),
  ...call('Bash', { command: 'vibem node ls' }, 'steamdeck online'),
  ...call(
    'Bash',
    {
      command:
        'vibem provision join-token 01M8SECQABCDEFGH --json > /tmp/t.json; python3 -I -c \'import json;print(json.load(open("/tmp/t.json"))["id"])\'',
    },
    'x',
  ),
  ...call(
    'Bash',
    { command: 'for i in $(seq 1 30); do vibem node ls | grep -qi steamdeck && break; sleep 5; done' },
    '',
  ),
  ...call(
    'Bash',
    { command: "sleep 45; vibem provision exec 01M8 'apt-get install -y docker.io && systemctl enable --now docker'" },
    'ok',
  ),
  ...call('Bash', { command: 'vibem task ls --status ready,backlog' }, 'error: invalid value for --status', true),
  ...call('Bash', { command: 'vibem task ls --status ready' }, 'VM-1'),
  ...call('mcp__vibem__get_node_history', { node: 'steamdeck' }, '{}'),
  ...call('Skill', { skill: 'vibem:project-setup' }, 'loaded'),
  ...call('Read', { file_path: '/tmp/claude-1001/x/tasks/abc.output' }, '...'),
  ...call(
    'Bash',
    { command: 'curl -s -H "Authorization: Bearer vbm_abcdefghijklmnopqrstuvwxyz" http://master/api/v1/health' },
    '{}',
  ),
  ...call('Bash', { command: 'npm test' }, 'FAIL src/a.test.ts\nError: expected 1 to be 2\n', true),
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false }),
];

describe('transcript tool calls (VM-811)', () => {
  it('parses Claude tool calls with results and the init line', () => {
    const r = parseTranscript(CONTROLLER_LINES);
    expect(r.provider).toBe('claude');
    expect(r.init?.permissionMode).toBe('bypassPermissions');
    expect(r.calls).toHaveLength(12);
    expect(r.calls[0]!.result).toMatchObject({ isError: true });
    expect(r.resultEvents).toBe(1);
  });

  it('reads the recorded Claude and Codex fixtures, with seqs', () => {
    const claude = fixture('claude/tool-call.jsonl');
    const c = parseTranscript(
      claude,
      claude.map((_, i) => i + 1),
    );
    expect(c.provider).toBe('claude');
    expect(c.calls.map((x) => toolCallLine(x))).toEqual(['#2 Read  /workspace/note.txt  ok']);
    const codex = parseTranscript(fixture('codex/tool-call.jsonl'));
    expect(codex.provider).toBe('codex');
    expect(codex.calls.map((x) => toolCallLine(x))).toEqual([
      'Bash  cat note.txt  ok',
      'mcp__playwright__browser_navigate  http://localhost:3000  ok',
      'Edit  /workspace/answer.txt  ok',
    ]);
    const recorded = parseTranscript(fixture('codex/recorded-tool-call.jsonl'));
    expect(recorded.calls.map((x) => x.name)).toEqual(['Bash']);
  });

  it('a failed Codex command is an error with its first error line', () => {
    const lines = [
      JSON.stringify({ type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'pnpm lint' } }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'i1',
          type: 'command_execution',
          command: 'pnpm lint',
          aggregated_output: 'linting…\nsrc/a.ts: error  no-unused-vars\n',
          exit_code: 1,
        },
      }),
    ];
    const [c] = parseTranscript(lines).calls;
    expect(toolErrorLine(c!)).toBe('Bash  pnpm lint  error: src/a.ts: error no-unused-vars');
  });

  it('classifies workarounds', () => {
    const loop = 'for i in $(seq 1 30); do vibem node ls | grep -qi x && break; sleep 5; done';
    expect(classifyCommand(loop).classes).toContain('poll-loop');
    const py = "vibem x --json > f.json; python3 -I -c 'import json'";
    expect(classifyCommand(py).classes).toEqual(expect.arrayContaining(['python', 'json-parse', 'vibem-to-file']));
    expect(classifyCommand("vibem provision exec 01M 'a && b'").classes).toContain('exec-script');
    expect(classifyCommand('curl -s http://x').classes).toContain('http');
    expect(classifyCommand('vibem task show VM-1 2>&1').classes).toEqual([]);
    expect(vibemPath(shellProgram('vibem task show VM-1').rest)).toBe('task show');
    expect(vibemPath(shellProgram('VIBEM_X=1 timeout 30 vibem run log 01M8Z2E3ABCDEFGHJKMNPQRSTV --raw').rest)).toBe(
      'run log',
    );
  });

  it('scans a run: errors, guessed commands, retries, MCP, skills, session; never prints a token', () => {
    const s = scanTranscript('01M8TEST', CONTROLLER_LINES);
    expect(s.errors).toHaveLength(2);
    expect(s.errors.filter((e) => e.guessed)).toHaveLength(1);
    expect(s.retries).toBe(2);
    expect(s.mcp).toEqual({ mcp__vibem__get_node_history: 1 });
    expect(s.skills).toEqual({ 'vibem:project-setup': 1 });
    expect(s.vibem['node ls']).toBe(2);
    expect(s.classes).toMatchObject({ 'poll-loop': 1, python: 1, 'tmp-files': 1, http: 1 });
    expect(s.session).toEqual({
      permission_mode: 'bypassPermissions',
      model: 'claude-opus-5-5',
      cli_version: '2.1.332',
      mcp_servers: ['vibem', 'pw (failed)'],
      skills: ['vibem:project-setup'],
    });
    const text = [...runScanLines(s), ...scanTotalsLines([s, s])].join('\n');
    expect(text).toContain(
      '12 tool calls (Bash 9, with vibem 7; MCP 1; Skill 1)  vibem errors 2 (guessed 1)  retries 2',
    );
    expect(text).toContain('error: missing or unknown subcommand  ← vibem node show steamdeck');
    expect(text).toContain('total: 2 runs, 24 tool calls, 4 vibem errors, 4 retries');
    expect(JSON.stringify(s) + text).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(redactLoose('Bearer abcdefghijklmnop token=hunter2hunter2')).toBe('Bearer *** token=***');
  });
});
