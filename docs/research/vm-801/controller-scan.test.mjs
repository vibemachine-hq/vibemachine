// Tests of the VM-801 transcript scan: `node --test docs/research/vm-801/controller-scan.test.mjs`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, parseRun, providerLines, redact, scanRun, markdown, vibemPath, program } from './controller-scan.mjs';

let n = 0;
const init = (extra = {}) =>
  JSON.stringify({
    type: 'system',
    subtype: 'init',
    permissionMode: 'bypassPermissions',
    model: 'claude-opus-5-5',
    claude_code_version: '2.1.332',
    tools: ['Bash', 'Read', 'Skill', 'mcp__vibem__get_node_history', 'mcp__vibem__inspect_container'],
    mcp_servers: [{ name: 'vibem', status: 'connected' }],
    skills: ['vibem:project-setup'],
    ...extra,
  });
const call = (name, input, result, isError = false) => {
  const id = `toolu_${++n}`;
  return [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: result, is_error: isError }] } }),
  ];
};

const lines = [
  init(),
  ...call('Bash', { command: 'vibem node show steamdeck' }, 'vibem node: missing or unknown subcommand\n  node ls …', true),
  ...call('Bash', { command: 'vibem node ls' }, 'steamdeck online'),
  ...call('Bash', { command: "vibem provision join-token 01M8SECQABCDEFGH --json > /tmp/t.json; python3 -I -c 'import json;print(json.load(open(\"/tmp/t.json\"))[\"id\"])'" }, 'x'),
  ...call('Bash', { command: 'for i in $(seq 1 30); do vibem node ls | grep -qi steamdeck && break; sleep 5; done' }, ''),
  ...call('Bash', { command: "sleep 45; vibem provision exec 01M8 'apt-get install -y docker.io && systemctl enable --now docker'" }, 'ok'),
  ...call('Bash', { command: 'vibem task ls --status ready,backlog' }, 'error: invalid value for --status: ready,backlog', true),
  ...call('Bash', { command: 'vibem task ls --status ready' }, 'VM-1'),
  ...call('mcp__vibem__get_node_history', { node: 'steamdeck' }, '{}'),
  ...call('Skill', { skill: 'vibem:project-setup' }, 'loaded'),
  ...call('Read', { file_path: '/tmp/claude-1001/x/tasks/abc.output' }, '...'),
  ...call('Bash', { command: 'curl -s -H "Authorization: Bearer vibem_abcdefghijklmnopqrstuvwxyz" http://master/api/v1/health' }, '{}'),
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false }),
];

test('parses Claude tool calls with their results and the init line', () => {
  const r = parseRun(lines);
  assert.equal(r.provider, 'claude');
  assert.equal(r.init.permissionMode, 'bypassPermissions');
  assert.equal(r.calls.length, 11);
  assert.equal(r.calls[0].result.isError, true);
});

test('classifies workarounds', () => {
  assert.deepEqual(classify('for i in $(seq 1 30); do vibem node ls | grep -qi x && break; sleep 5; done').classes.includes('poll-loop'), true);
  assert.ok(classify("vibem x --json > f.json; python3 -I -c 'import json'").classes.includes('python'));
  assert.ok(classify("vibem x --json > f.json; python3 -I -c 'import json'").classes.includes('json-parse'));
  assert.ok(classify("vibem provision exec 01M 'a && b'").classes.includes('exec-script'));
  assert.ok(classify('curl -s http://x').classes.includes('http'));
  assert.deepEqual(classify('vibem task show VM-1').classes, []);
  assert.equal(vibemPath(program('vibem task show VM-1').rest), 'task show');
  assert.equal(vibemPath(program('VIBEM_X=1 timeout 30 vibem run log 01M8Z2E3ABCDEFGHJKMNPQRSTV --raw').rest), 'run log');
});

test('scans a run: errors, guessed commands, retries, MCP and skills', () => {
  const s = scanRun('01M8TEST', lines, { lines: lines.length });
  assert.equal(s.errors.length, 2);
  assert.equal(s.errors.filter((e) => e.guessed).length, 1);
  assert.equal(s.retries, 2);
  assert.deepEqual(s.mcp, { mcp__vibem__get_node_history: 1 });
  assert.deepEqual(s.skills, { 'vibem:project-setup': 1 });
  assert.equal(s.vibem['node ls'], 2);
  assert.ok(s.classes['poll-loop'] === 1 && s.classes.python === 1 && s.classes['tmp-files'] === 1);
  const md = markdown([s]);
  assert.match(md, /missing or unknown subcommand/);
  assert.doesNotMatch(md, /abcdefghijklmnopqrstuvwxyz/);
});

test('reads the three dump formats', () => {
  const l = '{"type":"result"}';
  assert.deepEqual(providerLines(JSON.stringify({ items: [{ seq: 1, line: l }] })), [l]);
  assert.deepEqual(providerLines(`${l}\n${l}\n`), [l, l]);
  assert.deepEqual(providerLines(`#1 ${l}\n#2 ${l}`), [l, l]);
});

test('Codex command items become Bash calls', () => {
  const r = parseRun([
    '{"type":"item.completed","item":{"id":"i0","type":"command_execution","command":"/usr/bin/bash -lc \'vibem repo ls\'","aggregated_output":"vibem: missing or unknown subcommand","exit_code":2,"status":"completed"}}',
  ]);
  assert.equal(r.provider, 'codex');
  assert.equal(r.calls[0].input.command, 'vibem repo ls');
  assert.equal(scanRun('c', ['{"type":"item.completed","item":{"id":"i0","type":"command_execution","command":"vibem repo ls","aggregated_output":"vibem: missing or unknown subcommand","exit_code":2}}']).errors[0].guessed, true);
});

test('redacts tokens', () => {
  assert.equal(redact('Bearer abcdefghijklmnop'), 'Bearer ***');
  assert.equal(redact('vibem_abcdefghijklmnopqr'), 'vibem_***');
});

test('help output is no error; group help is counted apart from guesses', () => {
  const l = [
    ...call('Bash', { command: 'vibem task add --help 2>&1 | head' }, 'usage: vibem task add <title> [options]'),
    ...call('Bash', { command: 'vibem lane --help 2>&1 | head -20' }, 'vibem lane: missing or unknown subcommand', true),
    ...call('Bash', { command: 'vibem scheduler status' }, 'vibem: unknown command scheduler (vibem help lists the commands)', true),
    ...call('Bash', { command: 'vibem task ls 2>&1 | head; vibem node ls --json > /tmp/n.json' }, ''),
  ];
  const s = scanRun('x', l);
  assert.equal(s.errors.length, 2);
  assert.deepEqual(
    s.errors.map((e) => [e.groupHelp, e.guessed]),
    [
      [true, false],
      [false, true],
    ],
  );
  assert.ok(s.classes['vibem-to-file'] === 1);
  assert.equal(classify('vibem task ls 2>&1 | head').classes.includes('vibem-to-file'), false);
});
