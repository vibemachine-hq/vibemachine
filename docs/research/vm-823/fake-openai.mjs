// Fake OpenAI-compatible chat-completions server (VM-823 research): lets a harness CLI run end to end with no real
// provider. Turn 1 answers with a tool call (bash `echo hello > hi.txt` style, adapted per tool list), turn 2 with text.
// Usage: node fake-openai.mjs <port> <log.jsonl> [429]
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';

const port = Number(process.argv[2] ?? 3111);
const log = process.argv[3] ?? '/tmp/fake-openai.jsonl';
// Optional third argument `429`: every completion call answers 429 with a Retry-After (limit reporting probe).
const fail429 = process.argv[4] === '429';
let call = 0;

const chunk = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const base = (model) => ({ id: `chatcmpl-${call}`, object: 'chat.completion.chunk', created: 1, model });

createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const json = body ? JSON.parse(body) : {};
    const tools = (json.tools ?? []).map((t) => t.function?.name);
    appendFileSync(log, JSON.stringify({ method: req.method, url: req.url, bytes: body.length, model: json.model, stream: json.stream, tools, n_messages: json.messages?.length }) + '\n');
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-coder', object: 'model' }] }));
    }
    call++;
    if (fail429) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3600', 'x-ratelimit-reset': '1796540400000' });
      return res.end(JSON.stringify({ error: { message: 'Rate limit exceeded: free-models-per-day', code: 429 } }));
    }
    const model = json.model ?? 'fake-coder';
    const lastIsTool = json.messages?.at(-1)?.role === 'tool';
    const shell = tools.find((t) => /^(bash|shell|run_shell_command)$/.test(t));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (!lastIsTool && shell) {
      chunk(res, { ...base(model), choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: shell, arguments: '' } }] } }] });
      const args = shell === 'bash' ? { command: 'echo hello > hi.txt', description: 'write a file' } : { command: 'echo hello > hi.txt' };
      chunk(res, { ...base(model), choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }] });
      chunk(res, { ...base(model), choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      chunk(res, { ...base(model), choices: [{ index: 0, delta: { role: 'assistant', content: 'Done: wrote hi.txt.' } }] });
      chunk(res, { ...base(model), choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    }
    chunk(res, { ...base(model), choices: [], usage: { prompt_tokens: 1200, completion_tokens: 34, total_tokens: 1234, prompt_tokens_details: { cached_tokens: 1000 } } });
    res.end('data: [DONE]\n\n');
  });
}).listen(port, '127.0.0.1', () => console.error(`fake openai on ${port}`));
