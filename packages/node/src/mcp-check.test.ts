// MCP check (task 40) with a scripted runtime (stdio) and a local Streamable HTTP stub.
import { spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { listenServerOnTestPort } from '../../master/test/ports.js';
import { checkMcpServer, checkOnNode, SERVER_WITH_REQUESTS, stderrExcerpt } from './mcp-check.js';

const tools = [
  { name: 'resolve-library-id', description: 'Find a library', inputSchema: { type: 'object' } },
  { name: 'get-library-docs', description: 'Docs', inputSchema: { type: 'object' } },
];
const rpc = (id: number, result: unknown) => JSON.stringify({ jsonrpc: '2.0', id, result });

let server: Server | undefined;
afterEach(async () => {
  // close() alone waits for every open connection to end; fetch's keep-alive sockets that were not idle at that
  // instant kept it waiting past the 10 s hook timeout on a loaded gate (VM-559). Drop them all: the test is over.
  const s = server;
  server = undefined;
  if (!s) return;
  const closed = new Promise<void>((r) => s.close(() => r()));
  s.closeAllConnections();
  await closed;
});

describe('checkMcpServer (stdio via the runtime)', () => {
  it('starts the server in the run image, reads tools/list and estimates the schema cost', async () => {
    const runtime = new FakeRuntime().script({
      output: ['npm notice something', rpc(1, { protocolVersion: '2025-06-18' }), rpc(2, { tools })],
      hang: true,
    });
    const r = await checkMcpServer(
      { name: 'context7', transport: 'stdio', command: 'context7-mcp', args: ['--x'], env: { A: '1' } },
      { runtime, image: 'vibemachine-run:dev' },
    );
    expect(r).toMatchObject({ name: 'context7', ok: true, tools: ['resolve-library-id', 'get-library-docs'] });
    expect(r.schema_tokens).toBe(Math.ceil(JSON.stringify(tools).length / 4));
    const spec = runtime.started[0]!;
    expect(spec.image).toBe('vibemachine-run:dev');
    expect(spec.argv.slice(-2)).toEqual(['context7-mcp', '--x']);
    expect(spec.env.A).toBe('1');
    expect(JSON.parse(spec.env.VIBEM_MCP_REQUEST!.split('\n')[2]!)).toMatchObject({ method: 'tools/list' });
    expect(spec.limits?.memoryMb).toBe(1024);
    expect(spec.labels?.['vibem.kind']).toBe('mcp_install');
    expect((await runtime.list())[0]!.state).toBe('exited');
  });

  it('reports a server that exits without answering, with its last stderr lines', async () => {
    const runtime = new FakeRuntime().script({ output: ['Error: GITEA_ACCESS_TOKEN missing'], exitCode: 1 });
    const r = await checkMcpServer({ name: 'gitea', transport: 'stdio', command: 'gitea-mcp', args: [] }, { runtime });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/no tools\/list answer \(exit 1\): Error: GITEA_ACCESS_TOKEN missing/);
  });

  it('keeps the first error lines of npm output instead of its generic footer', () => {
    const npm = [
      'npm error code E404',
      'npm error 404 Not Found - GET https://registry.npmjs.org/@vibem-nonexistent%2fmcp-xyz - Not found',
      "npm error 404  '@vibem-nonexistent/mcp-xyz@*' is not in this registry.",
      'npm error 404',
      'npm error 404 Note that you can also install from a',
      'npm error 404 tarball, folder, http url, or git url.',
      'npm error A complete log of this run can be found in: /root/.npm/_logs/x.log',
    ];
    const ex = stderrExcerpt(npm);
    expect(ex).toMatch(/404 Not Found - GET https:\/\/registry\.npmjs\.org/);
    expect(ex).not.toMatch(/tarball/);
    expect(stderrExcerpt(['starting', 'listening', 'bye'])).toBe('starting | listening | bye');
  });

  it('reports JSON-RPC errors and a missing runtime', async () => {
    const runtime = new FakeRuntime().script({
      output: [JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32600, message: 'bad protocol' } })],
    });
    const r = await checkMcpServer({ name: 'x', transport: 'stdio', command: 'x', args: [] }, { runtime });
    expect(r).toMatchObject({ ok: false, error: 'initialize failed: bad protocol' });
    expect((await checkMcpServer({ name: 'x', transport: 'stdio', command: 'x', args: [] })).error).toBe(
      'stdio check needs a runtime',
    );
  });
});

describe('the shell around a stdio server (VM-3086)', () => {
  const sh = (...argv: string[]) =>
    spawnSync('sh', ['-c', SERVER_WITH_REQUESTS, 'sh', ...argv], {
      env: { ...process.env, VIBEM_MCP_REQUEST: 'one\ntwo', VIBEM_MCP_HOLD: '60' },
      encoding: 'utf8',
      timeout: 8000,
    });

  it('ends with the server and its exit code, not after the hold time', () => {
    expect(sh('no-such-mcp-server')).toMatchObject({ status: 127, stderr: expect.stringMatching(/not found/) });
    expect(sh('sh', '-c', 'exit 3').status).toBe(3);
  });

  it('gives the server every request and its arguments as they are', () => {
    const r = sh('sh', '-c', 'read -r a; read -r b; echo "$a+$b $1"', 'x', 'a b');
    expect(r).toMatchObject({ status: 0, stdout: 'one+two a b\n' });
  });
});

describe('checkOnNode with a project-only server (VM-3083)', () => {
  const dataDir = { tools: () => Promise.resolve([]), sessionData: () => Promise.reject(new Error('unused')) };
  const target = { name: 'r2', transport: 'stdio' as const, command: 'r2mcp', args: [] };
  const project = { id: '01PROJ', slug: 'shop' };
  const answer = { output: [rpc(1, {}), rpc(2, { tools })], hang: true };

  it.each([
    ['the project image', () => Promise.resolve('vibem-project-shop:latest'), 'vibem-project-shop:latest', true],
    ['the plain image its runs use', () => Promise.resolve(null), 'vibemachine-run:dev', true],
    ['the plain image, not the project one', () => Promise.resolve(undefined), 'vibemachine-run:dev', false],
    ['the plain image when Docker fails', () => Promise.reject(new Error('x')), 'vibemachine-run:dev', false],
  ])('starts in %s', async (_what, projectImage, image, own) => {
    const runtime = new FakeRuntime().script(answer);
    const r = await checkOnNode({ ...target, project }, dataDir, {
      runtime,
      image: 'vibemachine-run:dev',
      projectImage,
    });
    expect(r).toMatchObject({ ok: true, project_image: own });
    expect(runtime.started[0]!.image).toBe(image);
  });

  it('other servers keep the plain image and say nothing about a project', async () => {
    const runtime = new FakeRuntime().script(answer);
    const r = await checkOnNode(target, dataDir, { runtime, image: 'vibemachine-run:dev' });
    expect(r).not.toHaveProperty('project_image');
  });
});

describe('checkMcpServer (http)', () => {
  it('speaks Streamable HTTP with a session id and SSE answers', async () => {
    const seen: { method: string; session: string | undefined }[] = [];
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        const msg = JSON.parse(body) as { id?: number; method: string };
        seen.push({ method: msg.method, session: req.headers['mcp-session-id'] as string | undefined });
        if (msg.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'S1' });
          res.end(rpc(1, { protocolVersion: '2025-06-18' }));
        } else if (msg.method === 'tools/list') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`event: message\ndata: ${rpc(2, { tools })}\n\n`);
        } else {
          res.writeHead(202).end();
        }
      });
    });
    const port = await listenServerOnTestPort(server);
    const r = await checkMcpServer({
      name: 'remote',
      transport: 'http',
      url: `http://127.0.0.1:${port}/mcp`,
      args: [],
    });
    expect(r).toMatchObject({ ok: true, tools: ['resolve-library-id', 'get-library-docs'] });
    expect(seen).toEqual([
      { method: 'initialize', session: undefined },
      { method: 'notifications/initialized', session: 'S1' },
      { method: 'tools/list', session: 'S1' },
    ]);
  });

  it('reports HTTP errors and sse transport', async () => {
    const f = (async () => new Response('nope', { status: 401 })) as unknown as typeof fetch;
    const r = await checkMcpServer(
      { name: 'r', transport: 'http', url: 'http://x.invalid/mcp', args: [] },
      { fetch: f },
    );
    expect(r).toMatchObject({ ok: false, error: 'HTTP 401 from http://x.invalid/mcp' });
    expect((await checkMcpServer({ name: 's', transport: 'sse', url: 'http://x/sse', args: [] })).error).toMatch(/sse/);
  });
});
