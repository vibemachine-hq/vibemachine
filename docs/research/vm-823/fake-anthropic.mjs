// Fake Anthropic Messages server (VM-823 research), shaped like Ollama's /v1/messages: lets Claude Code run end to
// end against a non-Anthropic model name with no real provider. Turn 1 = a Bash tool call, turn 2 = text.
// Usage: node fake-anthropic.mjs <port> <log.jsonl> [429]
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';

const port = Number(process.argv[2] ?? 3113);
const log = process.argv[3] ?? '/tmp/fake-anthropic.jsonl';
const fail429 = process.argv[4] === '429';
const ev = (res, type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);

createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const json = body ? JSON.parse(body) : {};
    const tools = (json.tools ?? []).map((t) => t.name);
    const last = json.messages?.at(-1);
    const lastIsToolResult = Array.isArray(last?.content) && last.content.some((c) => c.type === 'tool_result');
    appendFileSync(log, JSON.stringify({ method: req.method, url: req.url, bytes: body.length, model: json.model, stream: json.stream, n_tools: tools.length, has_bash: tools.includes('Bash'), n_messages: json.messages?.length, auth: req.headers['x-api-key'] ? 'x-api-key' : req.headers.authorization ? 'bearer' : 'none' }) + '\n');
    if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not here' } }));
    }
    if (fail429) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3600' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Rate limit exceeded' } }));
    }
    const model = json.model;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    ev(res, 'message_start', { message: { id: 'msg_fake', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 1200, output_tokens: 1 } } });
    if (!lastIsToolResult && tools.includes('Bash') && json.stream) {
      ev(res, 'content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_fake1', name: 'Bash', input: {} } });
      ev(res, 'content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: 'echo hello > hi.txt', description: 'write a file' }) } });
      ev(res, 'content_block_stop', { index: 0 });
      ev(res, 'message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 30 } });
    } else {
      ev(res, 'content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      ev(res, 'content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Done: wrote hi.txt.' } });
      ev(res, 'content_block_stop', { index: 0 });
      ev(res, 'message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 6 } });
    }
    ev(res, 'message_stop', {});
    res.end();
  });
}).listen(port, '127.0.0.1', () => console.error(`fake anthropic on ${port}`));
